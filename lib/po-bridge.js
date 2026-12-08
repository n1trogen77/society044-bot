const puppeteer = require('puppeteer');
const { execSync } = require('child_process');
const https = require('https');
const http = require('http');
const { query, getOne } = require('./db');

// ---- 2captcha integration for reCAPTCHA ----
// mode: 'v2' | 'v3' | 'enterprise' | 'enterprise_v3'
// Global sticky session ID — set per login attempt so captcha solver and browser share same IP
let currentProxySessionId = null;

function solveCaptcha2(siteKey, pageUrl, action = 'submit', mode = 'v3') {
  const apiKey = process.env.CAPTCHA_API_KEY;
  if (!apiKey) throw new Error('CAPTCHA_API_KEY not set');

  return new Promise((resolve, reject) => {
    const params = {
      key: apiKey,
      method: 'userrecaptcha',
      googlekey: siteKey,
      pageurl: pageUrl,
      json: '1',
    };

    if (mode === 'enterprise_v3') {
      params.enterprise = '1';
      params.version = 'v3';
      params.action = action;
      params.min_score = '0.1';
      params.domain = 'recaptcha.net'; // domain param is v3-only per 2captcha docs
      console.log('[Captcha] Mode: Enterprise+v3, action:', action);
    } else if (mode === 'enterprise') {
      params.enterprise = '1';
      params.invisible = '1'; // PO uses invisible reCAPTCHA
      console.log('[Captcha] Mode: Enterprise v2 invisible');
    } else if (mode === 'v2') {
      params.invisible = '1';
      console.log('[Captcha] Mode: v2 invisible (standard)');
    } else {
      params.version = 'v3';
      params.action = action;
      params.min_score = '0.1';
      params.domain = 'recaptcha.net'; // domain param is v3-only per 2captcha docs
      console.log('[Captcha] Mode: v3, action:', action);
    }

    // Pass proxy to 2captcha so solver IP matches submission IP
    const proxyUrl = process.env.PROXY_URL; // e.g. http://gw.dataimpulse.com:823
    const proxyUser = process.env.PROXY_USER;
    const proxyPasswd = process.env.PROXY_PASS;
    const proxyCo = process.env.PROXY_COUNTRY || '';
    if (proxyUrl && proxyUser) {
      const hostPort = proxyUrl.replace(/^https?:\/\//, '');
      let pLogin = proxyCo ? `${proxyUser}__cr.${proxyCo}` : proxyUser;
      // Add sticky session to ensure same IP as browser
      if (currentProxySessionId) {
        pLogin += `__s.${currentProxySessionId}`;
      }
      params.proxy = `${pLogin}:${proxyPasswd}@${hostPort}`;
      params.proxytype = 'HTTP';
      console.log('[Captcha] Using proxy for solve:', hostPort, 'login:', pLogin.substring(0, 8) + '...');
    }

    const submitUrl = `https://2captcha.com/in.php?${new URLSearchParams(params)}`;
    // Log params (hide api key and proxy password)
    const logParams = { ...params, key: '***', proxy: params.proxy ? params.proxy.replace(/:[^:@]+@/, ':***@') : undefined };
    console.log('[Captcha] 2captcha params:', JSON.stringify(logParams));
    console.log('[Captcha] Submitting to 2captcha...');

    https.get(submitUrl, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          if (json.status !== 1) return reject(new Error('2captcha submit: ' + json.request));
          const taskId = json.request;
          console.log('[Captcha] Task id:', taskId);

          let attempts = 0;
          const poll = () => {
            attempts++;
            if (attempts > 30) return reject(new Error('Captcha solve timeout (150s)'));

            const resUrl = `https://2captcha.com/res.php?key=${apiKey}&action=get&id=${taskId}&json=1`;
            https.get(resUrl, (r) => {
              let rd = '';
              r.on('data', c => rd += c);
              r.on('end', () => {
                try {
                  const rj = JSON.parse(rd);
                  if (rj.status === 1) {
                    console.log('[Captcha] Solved! Token:', rj.request.length, 'chars');
                    return resolve(rj.request);
                  }
                  if (rj.request === 'CAPCHA_NOT_READY') {
                    setTimeout(poll, 5000);
                  } else {
                    reject(new Error('2captcha: ' + rj.request));
                  }
                } catch (e) { reject(e); }
              });
            }).on('error', reject);
          };
          setTimeout(poll, 15000); // first poll after 15s
        } catch (e) { reject(e); }
      });
    }).on('error', reject);
  });
}

// PO uses Enterprise reCAPTCHA with v3 key — try enterprise_v3 first
async function solveCaptchaWithFallback(siteKey, pageUrl, action) {
  // PO loads via api2/ (standard) — try standard v2 first
  const modes = ['v2', 'enterprise', 'v3', 'enterprise_v3'];
  const errors = [];
  for (const mode of modes) {
    console.log(`[Captcha] Trying mode: ${mode}...`);
    try {
      return await solveCaptcha2(siteKey, pageUrl, action, mode);
    } catch (e) {
      console.log(`[Captcha] ${mode} failed:`, e.message);
      errors.push(`${mode}: ${e.message}`);
    }
  }
  throw new Error(errors.join(' | '));
}

// ---- Direct HTTP login (bypasses Puppeteer entirely) ----
// Diagnoses whether the captcha token or Puppeteer is the problem
async function directHttpLogin(email, password) {
  const proxyUrl = process.env.PROXY_URL;
  const proxyUser = process.env.PROXY_USER;
  const proxyPass = process.env.PROXY_PASS;
  const proxyCo = process.env.PROXY_COUNTRY || '';

  // Build proxy agent
  let agent = null;
  if (proxyUrl && proxyUser) {
    const { HttpsProxyAgent } = require('https-proxy-agent');
    const pLogin = proxyCo ? `${proxyUser}__cr.${proxyCo}` : proxyUser;
    const proxyAuth = `http://${pLogin}:${proxyPass}@${proxyUrl.replace(/^https?:\/\//, '')}`;
    agent = new HttpsProxyAgent(proxyAuth);
    console.log('[DirectHTTP] Using proxy:', proxyUrl);
  }

  const fetchOpts = {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
    },
  };
  if (agent) fetchOpts.agent = agent;

  // Step 1: GET login page — collect cookies + hidden form fields
  console.log('[DirectHTTP] Step 1: GET login page...');
  const pageResp = await fetch(PO_LOGIN_URL, { ...fetchOpts, redirect: 'manual' });
  const setCookies = pageResp.headers.getSetCookie ? pageResp.headers.getSetCookie() :
    (pageResp.headers.raw?.()?.['set-cookie'] || []);
  const cookies = setCookies.map(c => c.split(';')[0]).join('; ');
  const html = await pageResp.text();
  console.log('[DirectHTTP] Got page, status:', pageResp.status, 'cookies:', cookies.substring(0, 100) + '...');

  // Step 2: Parse ALL form fields
  const formFields = {};
  const inputRegex = /<input[^>]*>/gi;
  let match;
  while ((match = inputRegex.exec(html)) !== null) {
    const tag = match[0];
    const nameMatch = tag.match(/name="([^"]+)"/);
    const valueMatch = tag.match(/value="([^"]*)"/);
    const typeMatch = tag.match(/type="([^"]+)"/);
    if (nameMatch) {
      formFields[nameMatch[1]] = {
        value: valueMatch ? valueMatch[1] : '',
        type: typeMatch ? typeMatch[1] : 'text'
      };
    }
  }
  console.log('[DirectHTTP] Form fields found:', JSON.stringify(Object.keys(formFields)));
  console.log('[DirectHTTP] Hidden fields:', JSON.stringify(
    Object.entries(formFields).filter(([k,v]) => v.type === 'hidden').map(([k,v]) => `${k}=${v.value.substring(0,30)}`)
  ));

  // Step 3: Find reCAPTCHA sitekey from HTML
  let v2Key = null;
  const iframeMatch = html.match(/recaptcha[^"]*[?&]k=([A-Za-z0-9_-]+)/);
  if (iframeMatch) v2Key = iframeMatch[1];
  const dataSitekeyMatch = html.match(/data-sitekey="([^"]+)"/);
  if (!v2Key && dataSitekeyMatch) v2Key = dataSitekeyMatch[1];
  // Check inline scripts for sitekey
  const scriptKeyMatch = html.match(/sitekey['":\s]+['"]([A-Za-z0-9_-]{30,})['"]/);
  if (!v2Key && scriptKeyMatch) v2Key = scriptKeyMatch[1];
  console.log('[DirectHTTP] reCAPTCHA key from page HTML:', v2Key);

  // Also check for v3 render key
  const renderMatch = html.match(/api\.js\?render=([A-Za-z0-9_-]+)/);
  const v3Key = renderMatch ? renderMatch[1] : null;
  console.log('[DirectHTTP] v3 render key from HTML:', v3Key);

  // Step 4: Solve captcha
  const keyToSolve = v2Key || v3Key;
  if (!keyToSolve) {
    return { error: 'no_sitekey', formFields: Object.keys(formFields), htmlSnippet: html.substring(0, 2000) };
  }

  // Try v2 invisible first, then other modes
  const modes = v2Key ? ['v2', 'enterprise'] : ['v3', 'enterprise_v3'];
  let token = null;
  let solvedMode = null;
  for (const mode of modes) {
    try {
      console.log(`[DirectHTTP] Solving captcha: key=${keyToSolve.substring(0,10)}... mode=${mode}`);
      token = await solveCaptcha2(keyToSolve, PO_LOGIN_URL, 'submit', mode);
      solvedMode = mode;
      console.log(`[DirectHTTP] Solved! mode=${mode}, token=${token.length} chars`);
      break;
    } catch (e) {
      console.log(`[DirectHTTP] ${mode} failed:`, e.message);
    }
  }
  if (!token) return { error: 'captcha_solve_failed' };

  // Step 5: Build POST body — include ALL hidden fields from the form
  const boundary = '----WebKitFormBoundary' + Math.random().toString(36).substring(2);
  let body = '';

  // Add hidden fields first (CSRF etc)
  for (const [name, info] of Object.entries(formFields)) {
    if (info.type === 'hidden') {
      body += `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${info.value}\r\n`;
    }
  }
  // submitLogin (empty submit button value)
  body += `--${boundary}\r\nContent-Disposition: form-data; name="submitLogin"\r\n\r\n\r\n`;
  body += `--${boundary}\r\nContent-Disposition: form-data; name="email"\r\n\r\n${email}\r\n`;
  body += `--${boundary}\r\nContent-Disposition: form-data; name="password"\r\n\r\n${password}\r\n`;
  body += `--${boundary}\r\nContent-Disposition: form-data; name="g-recaptcha-response"\r\n\r\n${token}\r\n`;
  body += `--${boundary}\r\nContent-Disposition: form-data; name="remember"\r\n\r\non\r\n`;
  body += `--${boundary}--\r\n`;

  console.log('[DirectHTTP] POST body fields: submitLogin, email, password, g-recaptcha-response, remember + hidden:',
    Object.entries(formFields).filter(([k,v]) => v.type === 'hidden').map(([k]) => k).join(', '));

  // Step 6: POST login
  console.log('[DirectHTTP] Step 6: POST login...');
  const loginResp = await fetch(PO_LOGIN_URL, {
    method: 'POST',
    headers: {
      ...fetchOpts.headers,
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'Cookie': cookies,
      'Origin': 'https://pocketoption.com',
      'Referer': PO_LOGIN_URL,
    },
    body,
    redirect: 'manual',
    ...(agent ? { agent } : {}),
  });

  const respStatus = loginResp.status;
  const respBody = await loginResp.text();
  const respCookies = loginResp.headers.getSetCookie ? loginResp.headers.getSetCookie() :
    (loginResp.headers.raw?.()?.['set-cookie'] || []);

  console.log('[DirectHTTP] Response status:', respStatus);
  console.log('[DirectHTTP] Response body:', respBody.substring(0, 500));
  console.log('[DirectHTTP] Response cookies:', respCookies.length);

  return {
    method: 'direct_http',
    solvedMode,
    sitekey: keyToSolve,
    tokenLength: token.length,
    formFieldsFound: Object.keys(formFields),
    hiddenFields: Object.entries(formFields).filter(([k,v]) => v.type === 'hidden').map(([k,v]) => ({ name: k, value: v.value.substring(0, 50) })),
    responseStatus: respStatus,
    responseBody: respBody.substring(0, 1000),
    responseCookies: respCookies.length,
  };
}

// In-memory map: userId → { browser, page, ws }
const activeBridges = new Map();

const PO_LOGIN_URL = 'https://pocketoption.com/en/login/';
const PO_CABINET_URL = 'https://pocketoption.com/en/cabinet/';
const PO_WS_PATTERN = /wss?:\/\/.*pocketoption.*\/socket\.io/;

// Find Chromium at runtime (Nix store hash changes every deploy)
function findChromium() {
  if (process.env.PUPPETEER_EXECUTABLE_PATH) {
    return process.env.PUPPETEER_EXECUTABLE_PATH;
  }
  for (const name of ['chromium', 'chromium-browser', 'google-chrome']) {
    try {
      return execSync(`which ${name}`).toString().trim();
    } catch {}
  }
  return null; // fallback to Puppeteer bundled
}

/**
 * Launch Puppeteer, navigate to PO login page,
 * let user see the page (for captcha if needed).
 * Returns page screenshot as base64 for the user to see.
 */
async function startLogin(userId) {
  // Clean up any existing bridge
  await closeBridge(userId);

  const proxyUrl = process.env.PROXY_URL; // e.g. http://host:port

  const launchOpts = {
    headless: 'new',
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--single-process',
      '--disable-blink-features=AutomationControlled',  // key: removes automation flag
      '--disable-features=IsolateOrigins,site-per-process',
      '--disable-infobars',
      '--window-size=1280,800',
      '--start-maximized',
    ],
  };

  // Add residential proxy if configured
  if (proxyUrl) {
    launchOpts.args.push(`--proxy-server=${proxyUrl}`);
    console.log('[PO Bridge] Using proxy:', proxyUrl);
  }

  // Use system Chromium on Railway / production
  const chromiumPath = findChromium();
  if (chromiumPath) {
    launchOpts.executablePath = chromiumPath;
    console.log('[PO Bridge] Using Chromium:', chromiumPath);
  }

  const browser = await puppeteer.launch(launchOpts);

  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800 });

  // Authenticate with proxy if credentials provided
  // DataImpulse: USERNAME__cr.XX for country, __s.SESSIONID for sticky IP
  // Generate sticky session so captcha solver and browser share same IP
  currentProxySessionId = 'po' + Date.now();
  if (process.env.PROXY_USER && process.env.PROXY_PASS) {
    let proxyUser = process.env.PROXY_COUNTRY
      ? `${process.env.PROXY_USER}__cr.${process.env.PROXY_COUNTRY}`
      : process.env.PROXY_USER;
    proxyUser += `__s.${currentProxySessionId}`;
    await page.authenticate({
      username: proxyUser,
      password: process.env.PROXY_PASS,
    });
    console.log('[PO Bridge] Proxy auth set, country:', process.env.PROXY_COUNTRY || 'any', 'session:', currentProxySessionId);
  }

  // Comprehensive stealth patches (replicate puppeteer-extra-plugin-stealth)
  await page.evaluateOnNewDocument(() => {
    // 1. Hide webdriver flag
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    delete navigator.__proto__.webdriver;

    // 2. Realistic plugins (not just numbers — proper PluginArray-like objects)
    const makePlugin = (name, desc, filename, mimeType) => {
      const plugin = { name, description: desc, filename, length: 1 };
      plugin[0] = { type: mimeType, suffixes: '', description: desc, enabledPlugin: plugin };
      return plugin;
    };
    const plugins = [
      makePlugin('Chrome PDF Plugin', 'Portable Document Format', 'internal-pdf-viewer', 'application/x-google-chrome-pdf'),
      makePlugin('Chrome PDF Viewer', '', 'mhjfbmdgcfjbbpaeojofohoefgiehjai', 'application/pdf'),
      makePlugin('Native Client', '', 'internal-nacl-plugin', 'application/x-nacl'),
    ];
    Object.defineProperty(navigator, 'plugins', {
      get: () => {
        const arr = plugins;
        arr.item = (i) => arr[i] || null;
        arr.namedItem = (n) => arr.find(p => p.name === n) || null;
        arr.refresh = () => {};
        return arr;
      },
    });

    // 3. Realistic mimeTypes
    Object.defineProperty(navigator, 'mimeTypes', {
      get: () => {
        const mimes = plugins.map(p => p[0]);
        mimes.item = (i) => mimes[i] || null;
        mimes.namedItem = (n) => mimes.find(m => m.type === n) || null;
        return mimes;
      },
    });

    // 4. Languages
    Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en', 'ru'] });

    // 5. Hardware concurrency & device memory (realistic desktop values)
    Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => 8 });
    Object.defineProperty(navigator, 'deviceMemory', { get: () => 8 });

    // 6. Full chrome object (not just runtime — csi, loadTimes, app)
    window.chrome = {
      app: {
        isInstalled: false,
        InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' },
        RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' },
        getDetails: () => null,
        getIsInstalled: () => false,
      },
      csi: () => ({}),
      loadTimes: () => ({
        commitLoadTime: Date.now() / 1000,
        connectionInfo: 'h2',
        finishDocumentLoadTime: Date.now() / 1000 + 0.5,
        finishLoadTime: Date.now() / 1000 + 1,
        firstPaintAfterLoadTime: 0,
        firstPaintTime: Date.now() / 1000 + 0.3,
        navigationType: 'Other',
        npnNegotiatedProtocol: 'h2',
        requestTime: Date.now() / 1000 - 0.5,
        startLoadTime: Date.now() / 1000 - 0.5,
        wasAlternateProtocolAvailable: false,
        wasFetchedViaSpdy: true,
        wasNpnNegotiated: true,
      }),
      runtime: {
        OnInstalledReason: { CHROME_UPDATE: 'chrome_update', INSTALL: 'install', SHARED_MODULE_UPDATE: 'shared_module_update', UPDATE: 'update' },
        OnRestartRequiredReason: { APP_UPDATE: 'app_update', OS_UPDATE: 'os_update', PERIODIC: 'periodic' },
        PlatformArch: { ARM: 'arm', MIPS: 'mips', MIPS64: 'mips64', X86_32: 'x86-32', X86_64: 'x86-64' },
        PlatformOs: { ANDROID: 'android', CROS: 'cros', LINUX: 'linux', MAC: 'mac', OPENBSD: 'openbsd', WIN: 'win' },
        RequestUpdateCheckStatus: { NO_UPDATE: 'no_update', THROTTLED: 'throttled', UPDATE_AVAILABLE: 'update_available' },
        connect: () => ({ onDisconnect: { addListener: () => {} }, onMessage: { addListener: () => {} }, postMessage: () => {}, disconnect: () => {} }),
        sendMessage: () => {},
      },
    };

    // 7. Permissions API — realistic behavior
    const origQuery = window.navigator.permissions?.query;
    if (origQuery) {
      const handler = {
        apply(target, ctx, args) {
          const param = (args || [])[0];
          if (param && param.name === 'notifications') {
            return Promise.resolve({ state: Notification.permission, onchange: null });
          }
          return Reflect.apply(target, ctx, args);
        },
      };
      window.navigator.permissions.query = new Proxy(origQuery, handler);
    }

    // 8. WebGL — spoof vendor/renderer to look like real GPU
    const getParamOrig = WebGLRenderingContext.prototype.getParameter;
    WebGLRenderingContext.prototype.getParameter = function(param) {
      if (param === 37445) return 'Google Inc. (NVIDIA)';        // UNMASKED_VENDOR_WEBGL
      if (param === 37446) return 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1660 SUPER Direct3D11 vs_5_0 ps_5_0, D3D11)'; // UNMASKED_RENDERER_WEBGL
      return getParamOrig.call(this, param);
    };
    const getParam2Orig = WebGL2RenderingContext.prototype.getParameter;
    WebGL2RenderingContext.prototype.getParameter = function(param) {
      if (param === 37445) return 'Google Inc. (NVIDIA)';
      if (param === 37446) return 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1660 SUPER Direct3D11 vs_5_0 ps_5_0, D3D11)';
      return getParam2Orig.call(this, param);
    };

    // 9. Window dimensions (match viewport to outer dimensions)
    Object.defineProperty(window, 'outerWidth', { get: () => window.innerWidth });
    Object.defineProperty(window, 'outerHeight', { get: () => window.innerHeight + 85 }); // browser chrome

    // 10. Connection API
    Object.defineProperty(navigator, 'connection', {
      get: () => ({
        effectiveType: '4g',
        rtt: 50,
        downlink: 10,
        saveData: false,
        onchange: null,
      }),
    });

    // 11. Prevent iframe contentWindow detection
    try {
      const elementDescriptor = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentWindow');
      if (elementDescriptor) {
        Object.defineProperty(HTMLIFrameElement.prototype, 'contentWindow', {
          get: function() {
            const iframe = elementDescriptor.get.call(this);
            if (!iframe) return iframe;
            // Patch the iframe's navigator too
            try { Object.defineProperty(iframe.navigator, 'webdriver', { get: () => undefined }); } catch(e) {}
            return iframe;
          },
        });
      }
    } catch (e) {}

    // 12. Remove sourceURL hints from evaluateOnNewDocument
    // (hide that code was injected)
    const toStringProxy = (obj, str) => {
      const handler = { apply: () => str };
      obj.toString = new Proxy(obj.toString, handler);
    };
  });

  // Set a realistic user agent
  await page.setUserAgent(
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
  );

  activeBridges.set(userId, { browser, page, status: 'login_page' });

  // Residential proxies are slow — allow up to 90s, try networkidle2 first, fall back to load
  try {
    await page.goto(PO_LOGIN_URL, { waitUntil: 'networkidle2', timeout: 90000 });
  } catch (navErr) {
    if (navErr.message.includes('timeout') || navErr.message.includes('Timeout')) {
      console.log('[PO Bridge] networkidle2 timed out, retrying with waitUntil=load');
      await page.goto(PO_LOGIN_URL, { waitUntil: 'load', timeout: 90000 });
    } else {
      throw navErr;
    }
  }

  // Take screenshot so the user can see captcha if present
  const screenshot = await page.screenshot({ encoding: 'base64', type: 'jpeg', quality: 70 });

  return { ok: true, screenshot, status: 'login_page' };
}

/**
 * Submit credentials that the user entered on our site.
 * Server types them into Puppeteer's PO login form.
 */
async function submitCredentials(userId, email, password) {
  const bridge = activeBridges.get(userId);
  if (!bridge || !bridge.page) {
    return { ok: false, error: 'no_session', message: 'Start login first' };
  }

  const { page } = bridge;

  try {
    const currentUrl = page.url();
    console.log('[PO Bridge] Current URL:', currentUrl);

    // Wait for PO SPA to render login form — try several selectors with waitForSelector
    const waitSelectors = [
      'input[type="email"]',
      'input[name="email"]',
      'input[autocomplete="email"]',
      'input[type="text"]',
      'input[placeholder*="mail"]',
      'input[placeholder*="E-mail"]',
      'input[placeholder*="Email"]',
    ];

    let emailInput = null;
    let targetFrame = page;

    // First, wait up to 30s for ANY input to appear (SPA rendering)
    console.log('[PO Bridge] Waiting for login form to render...');
    try {
      await page.waitForSelector('input', { timeout: 30000 });
      console.log('[PO Bridge] Input elements appeared on page');
    } catch (e) {
      console.log('[PO Bridge] No inputs after 30s wait, checking iframes...');
    }

    // Extra wait for SPA hydration
    await new Promise(r => setTimeout(r, 3000));

    // Check all frames (main + iframes)
    const frames = page.frames();
    console.log('[PO Bridge] Frames found:', frames.length);

    let allInputsDebug = [];

    for (const frame of frames) {
      try {
        const frameInputs = await frame.evaluate(() => {
          const allInputs = [...document.querySelectorAll('input')];
          return allInputs.map(el => ({
            type: el.type,
            name: el.name,
            placeholder: el.placeholder,
            id: el.id,
            className: (el.className || '').substring(0, 80),
            visible: el.offsetParent !== null,
            tag: el.tagName,
          }));
        });

        const frameUrl = frame.url().substring(0, 80);
        console.log(`[PO Bridge] Frame "${frameUrl}" inputs:`, JSON.stringify(frameInputs));
        allInputsDebug.push({ frame: frameUrl, inputs: frameInputs });

        // Try selectors on this frame
        if (!emailInput) {
          for (const sel of waitSelectors) {
            const el = await frame.$(sel);
            if (el) {
              emailInput = el;
              targetFrame = frame;
              console.log('[PO Bridge] Email input found with:', sel, 'in frame:', frameUrl);
              break;
            }
          }

          // Fallback: first non-password, non-hidden input
          if (!emailInput && frameInputs.length > 0) {
            const el = await frame.$('input:not([type="password"]):not([type="hidden"]):not([type="checkbox"]):not([type="submit"]):not([type="radio"])');
            if (el) {
              emailInput = el;
              targetFrame = frame;
              console.log('[PO Bridge] Email input via fallback in frame:', frameUrl);
            }
          }
        }
      } catch (e) {
        // Cross-origin frame, skip
      }
    }

    // Log page title and HTML snippet for debugging
    const pageTitle = await page.title().catch(() => 'unknown');
    const bodySnippet = await page.evaluate(() => {
      return (document.body?.innerHTML || '').substring(0, 1500);
    }).catch(() => 'failed to read');
    console.log('[PO Bridge] Page title:', pageTitle);
    console.log('[PO Bridge] HTML snippet:', bodySnippet.substring(0, 500));

    if (!emailInput) {
      const screenshot = await page.screenshot({ encoding: 'base64', type: 'jpeg', quality: 70 });
      return {
        ok: false,
        error: 'no_email_field',
        message: 'Email input not found on ' + currentUrl,
        screenshot,
        debug: { pageTitle, frames: allInputsDebug, htmlSnippet: bodySnippet.substring(0, 800) },
      };
    }

    await emailInput.click({ clickCount: 3 });
    await emailInput.type(email, { delay: 50 });

    // Find password input
    const passInput = await targetFrame.$('input[type="password"]');
    if (!passInput) {
      const screenshot = await page.screenshot({ encoding: 'base64', type: 'jpeg', quality: 70 });
      return { ok: false, error: 'no_pass_field', message: 'Password input not found', screenshot };
    }
    await passInput.click();
    await passInput.type(password, { delay: 50 });

    // Solve reCAPTCHA v3 before submitting
    let captchaStatus = 'skipped';
    let solvedCaptchaToken = null;
    let v2Token = null, v3Token = null;
    if (process.env.CAPTCHA_API_KEY) {
      try {
        // Detect reCAPTCHA siteKey — collect ALL keys, prefer non-v3
        const siteKey = await page.evaluate(() => {
          const allKeys = new Set();
          let v3RenderKey = null;

          // 1. Script src render= (v3 invisible key)
          document.querySelectorAll('script[src*="recaptcha"]').forEach(s => {
            const m = s.src.match(/render=([^&]+)/);
            if (m && m[1] !== 'explicit' && m[1].startsWith('6L')) {
              v3RenderKey = m[1];
              allKeys.add(m[1]);
            }
          });

          // 2. data-sitekey attribute
          document.querySelectorAll('[data-sitekey]').forEach(el => {
            const k = el.getAttribute('data-sitekey');
            if (k && k.startsWith('6L')) allKeys.add(k);
          });

          // 3. Iframe URLs — most reliable for PO
          document.querySelectorAll('iframe[src*="recaptcha"]').forEach(iframe => {
            const m = iframe.src.match(/[?&]k=([^&]+)/);
            if (m && m[1].startsWith('6L')) allKeys.add(m[1]);
          });

          // 4. grecaptcha config object
          if (window.___grecaptcha_cfg && window.___grecaptcha_cfg.clients) {
            const findKeys = (obj, depth = 0) => {
              if (depth > 5 || !obj) return;
              for (const prop of Object.keys(obj)) {
                const v = obj[prop];
                if (typeof v === 'string' && v.startsWith('6L') && v.length > 30) allKeys.add(v);
                else if (typeof v === 'object' && v) findKeys(v, depth + 1);
              }
            };
            Object.values(window.___grecaptcha_cfg.clients).forEach(c => findKeys(c));
          }

          // 5. Inline script sitekey mentions
          document.querySelectorAll('script').forEach(s => {
            const text = s.textContent || '';
            const m = text.match(/sitekey['":\s]+['"]?(6L[a-zA-Z0-9_-]{38})/);
            if (m) allKeys.add(m[1]);
          });

          console.log('[Captcha] All keys found:', [...allKeys], 'v3RenderKey:', v3RenderKey);

          // PO calls grecaptcha.execute(v3Key) on submit — server verifies with v3 secret
          // So we MUST solve with the v3 render key in v3 mode
          // Return { v3Key, v2Key } so we can try both
          const nonV3 = [...allKeys].filter(k => k !== v3RenderKey);
          return {
            v3Key: v3RenderKey,
            v2Key: nonV3.length > 0 ? nonV3[0] : null,
            allKeys: [...allKeys]
          };
        });

        // siteKey is now an object: { v3Key, v2Key, allKeys }
        const keyInfo = siteKey;
        const primaryKey = keyInfo?.v3Key || keyInfo?.v2Key || (typeof keyInfo === 'string' ? keyInfo : null);

        if (primaryKey) {
          captchaStatus = 'solving';
          console.log('[PO Bridge] reCAPTCHA keys found:', JSON.stringify(keyInfo));
          // Detect the reCAPTCHA action from the page
          const detectedAction = await page.evaluate(() => {
            const scripts = [...document.querySelectorAll('script')];
            for (const s of scripts) {
              const text = s.textContent || s.innerText || '';
              const m = text.match(/grecaptcha\.execute\s*\([^,]+,\s*\{[^}]*action\s*:\s*['"]([^'"]+)['"]/);
              if (m) return m[1];
            }
            const all = document.querySelectorAll('[onclick*="grecaptcha"], [data-action]');
            for (const el of all) {
              const act = el.getAttribute('data-action');
              if (act) return act;
            }
            return null;
          });
          const captchaAction = detectedAction || 'submit';

          // Strategy: solve BOTH v2 AND v3 keys in PARALLEL
          // PO's login form has TWO recaptcha tokens:
          //   - "g-recaptcha-response" → v2 invisible token (verified with v2 secret)
          //   - "token" → v3 token from grecaptcha.execute(v3Key) (verified with v3 secret)
          // We MUST provide both correct tokens, otherwise "Wrong captcha token verify"

          v2Token = null; v3Token = null;
          const solvePromises = [];

          if (keyInfo.v2Key) {
            console.log(`[PO Bridge] Solving v2 key (${keyInfo.v2Key.substring(0, 10)}...) mode: v2 invisible`);
            solvePromises.push(
              solveCaptcha2(keyInfo.v2Key, PO_LOGIN_URL, captchaAction, 'v2')
                .then(t => { v2Token = t; console.log(`[PO Bridge] v2 solved! ${t.length} chars`); })
                .catch(e => console.log(`[PO Bridge] v2 solve failed: ${e.message}`))
            );
          }
          if (keyInfo.v3Key) {
            console.log(`[PO Bridge] Solving v3 key (${keyInfo.v3Key.substring(0, 10)}...) mode: v3`);
            solvePromises.push(
              solveCaptcha2(keyInfo.v3Key, PO_LOGIN_URL, captchaAction, 'v3')
                .then(t => { v3Token = t; console.log(`[PO Bridge] v3 solved! ${t.length} chars`); })
                .catch(e => console.log(`[PO Bridge] v3 solve failed: ${e.message}`))
            );
          }

          await Promise.all(solvePromises);

          // Need at least one token
          const token = v2Token || v3Token;
          if (!token) throw new Error('All captcha solve attempts failed');

          const solvedWith = (v2Token ? 'v2' : '') + (v2Token && v3Token ? '+' : '') + (v3Token ? 'v3' : '');
          solvedCaptchaToken = token; // primary token for interception fallback
          captchaStatus = 'solved';
          console.log(`[PO Bridge] Solved: ${solvedWith}. v2=${v2Token ? v2Token.length : 'none'}, v3=${v3Token ? v3Token.length : 'none'}`);

          // Inject tokens: override grecaptcha.execute to return correct token per key
          const injected = await page.evaluate((v2Tok, v3Tok, v2Key, v3Key) => {
            const results = [];

            // METHOD 1 (critical): KEY-AWARE override of grecaptcha.execute
            // PO calls grecaptcha.execute(v3Key, {action}) → expects v3 token for "token" field
            // PO's invisible v2 widget callback → expects v2 token for "g-recaptcha-response"
            if (window.grecaptcha) {
              const origExecute = window.grecaptcha.execute;
              window.grecaptcha.execute = function(keyOrId, opts) {
                // If first arg matches v3 key → return v3 token
                if (v3Tok && typeof keyOrId === 'string' && keyOrId === v3Key) {
                  console.log('[Injected] grecaptcha.execute(v3Key) → returning v3 token (' + v3Tok.length + ' chars)');
                  return Promise.resolve(v3Tok);
                }
                // If first arg matches v2 key → return v2 token
                if (v2Tok && typeof keyOrId === 'string' && keyOrId === v2Key) {
                  console.log('[Injected] grecaptcha.execute(v2Key) → returning v2 token (' + v2Tok.length + ' chars)');
                  return Promise.resolve(v2Tok);
                }
                // Widget ID (integer) or unknown → return v2 token (invisible widget)
                const fallback = v2Tok || v3Tok;
                console.log('[Injected] grecaptcha.execute(' + keyOrId + ') → fallback token (' + fallback.length + ' chars)');
                return Promise.resolve(fallback);
              };
              if (!window.grecaptcha.ready) {
                window.grecaptcha.ready = function(cb) { cb(); };
              }
              results.push('execute_key_aware');

              // Also override enterprise.execute
              if (window.grecaptcha.enterprise) {
                window.grecaptcha.enterprise.execute = function(keyOrId, opts) {
                  if (v3Tok && typeof keyOrId === 'string' && keyOrId === v3Key) {
                    return Promise.resolve(v3Tok);
                  }
                  return Promise.resolve(v2Tok || v3Tok);
                };
                results.push('enterprise_key_aware');
              }
            }

            // METHOD 2: Set v2 textareas to v2 token
            const v2FallbackTok = v2Tok || v3Tok;
            document.querySelectorAll('textarea[name="g-recaptcha-response"], [id^="g-recaptcha-response"]').forEach(el => {
              el.value = v2FallbackTok;
              results.push('textarea_set');
            });

            // METHOD 3: Create hidden textarea if none existed
            if (!document.querySelector('textarea[name="g-recaptcha-response"]')) {
              const el = document.createElement('textarea');
              el.name = 'g-recaptcha-response';
              el.id = 'g-recaptcha-response';
              el.value = v2FallbackTok;
              el.style.display = 'none';
              document.body.appendChild(el);
              results.push('textarea_created');
            }

            return results;
          }, v2Token, v3Token, keyInfo.v2Key, keyInfo.v3Key);

          console.log('[PO Bridge] Token injection results:', injected);
          captchaStatus = 'injected:' + injected.join(',');
          await new Promise(r => setTimeout(r, 1000));
        } else {
          captchaStatus = 'no_sitekey_found';
          console.log('[PO Bridge] No reCAPTCHA siteKey found on page');
        }
      } catch (captchaErr) {
        captchaStatus = 'error:' + captchaErr.message;
        console.error('[PO Bridge] Captcha solving failed:', captchaErr.message);
      }
    } else {
      captchaStatus = 'no_api_key';
      console.log('[PO Bridge] No CAPTCHA_API_KEY set');
    }
    console.log('[PO Bridge] Captcha status:', captchaStatus);

    // Intercept network requests to log and modify the login POST
    let loginPostBody = null;
    let loginPostUrl = null;
    let loginResponseBody = null;
    const solvedToken = solvedCaptchaToken;
    // Keep references to both tokens for field-specific injection
    const solvedV2Token = v2Token;
    const solvedV3Token = v3Token;

    await page.setRequestInterception(true);
    page.on('request', (req) => {
      const url = req.url();
      const method = req.method();
      // Log any POST to login-related endpoints
      if (method === 'POST' && (url.includes('login') || url.includes('auth') || url.includes('sign'))) {
        loginPostUrl = url;
        loginPostBody = req.postData();
        console.log('[PO Bridge] LOGIN POST intercepted:', url);
        console.log('[PO Bridge] POST body (full):', loginPostBody?.substring(0, 2000));

        // DIAGNOSTIC: Extract and log the ORIGINAL token PO's JS put in the form
        if (loginPostBody && loginPostBody.includes('g-recaptcha-response')) {
          const marker = 'name="g-recaptcha-response"';
          const mi = loginPostBody.indexOf(marker);
          if (mi !== -1) {
            let s = loginPostBody.indexOf('\r\n\r\n', mi);
            let sl = 4;
            if (s === -1) { s = loginPostBody.indexOf('\n\n', mi); sl = 2; }
            if (s !== -1) {
              const vs = s + sl;
              let ve = loginPostBody.indexOf('\r\n--', vs);
              if (ve === -1) ve = loginPostBody.indexOf('\n--', vs);
              if (ve !== -1) {
                const origToken = loginPostBody.substring(vs, ve);
                console.log('[PO Bridge] ORIGINAL token from PO JS:', origToken.length, 'chars');
                console.log('[PO Bridge] ORIGINAL token first 50:', origToken.substring(0, 50));
                console.log('[PO Bridge] ORIGINAL token last 50:', origToken.substring(origToken.length - 50));
                if (solvedToken) {
                  console.log('[PO Bridge] Tokens match?', origToken === solvedToken);
                  console.log('[PO Bridge] Solved token first 50:', solvedToken.substring(0, 50));
                }
              }
            }
          }
        }

        // Log ALL form fields in multipart body with their values
        const fieldRegex = /name="([^"]+)"/g;
        const fields = [];
        let fm;
        while ((fm = fieldRegex.exec(loginPostBody)) !== null) fields.push(fm[1]);
        console.log('[PO Bridge] ALL form fields in POST:', JSON.stringify(fields));

        // Extract and log EACH field's value (especially the mysterious "token" field)
        for (const fieldName of fields) {
          const fMarker = 'name="' + fieldName + '"';
          const fIdx = loginPostBody.indexOf(fMarker);
          if (fIdx !== -1) {
            let fSep = loginPostBody.indexOf('\r\n\r\n', fIdx);
            let fSepLen = 4;
            if (fSep === -1) { fSep = loginPostBody.indexOf('\n\n', fIdx); fSepLen = 2; }
            if (fSep !== -1) {
              const fValStart = fSep + fSepLen;
              let fValEnd = loginPostBody.indexOf('\r\n--', fValStart);
              if (fValEnd === -1) fValEnd = loginPostBody.indexOf('\n--', fValStart);
              if (fValEnd !== -1) {
                const fVal = loginPostBody.substring(fValStart, fValEnd);
                if (fieldName === 'g-recaptcha-response' || fieldName === 'token') {
                  console.log('[PO Bridge] FIELD "' + fieldName + '": length=' + fVal.length + ', first60=' + fVal.substring(0, 60) + ', last40=' + fVal.substring(Math.max(0, fVal.length - 40)));
                } else {
                  console.log('[PO Bridge] FIELD "' + fieldName + '": "' + fVal.substring(0, 100) + '"');
                }
              }
            }
          }
        }

        // If POST body has recaptcha field, inject our solved tokens
        const v2ForField = solvedV2Token || solvedToken;
        if (v2ForField && loginPostBody && loginPostBody.includes('g-recaptcha-response')) {
          try {
            let modified = loginPostBody;
            let injectedFormat = null;

            // Multipart form-data — inject V2 token into g-recaptcha-response
            const marker = 'name="g-recaptcha-response"';
            const markerIdx = loginPostBody.indexOf(marker);
            if (markerIdx !== -1) {
              let sep = loginPostBody.indexOf('\r\n\r\n', markerIdx);
              let sepLen = 4;
              if (sep === -1) { sep = loginPostBody.indexOf('\n\n', markerIdx); sepLen = 2; }
              if (sep !== -1) {
                const valueStart = sep + sepLen;
                let valueEnd = loginPostBody.indexOf('\r\n--', valueStart);
                if (valueEnd === -1) valueEnd = loginPostBody.indexOf('\n--', valueStart);
                if (valueEnd !== -1) {
                  const oldVal = loginPostBody.substring(valueStart, valueEnd);
                  modified = loginPostBody.substring(0, valueStart) + v2ForField + loginPostBody.substring(valueEnd);
                  injectedFormat = 'multipart';
                  console.log('[PO Bridge] g-recaptcha-response: old ' + oldVal.length + ' → V2 token ' + v2ForField.length + ' chars');

                  // ALSO inject v3 token into "token" field if it exists and we have a v3 token
                  const tokenFieldVal = solvedV3Token || solvedToken;
                  const tokenMarker = 'name="token"';
                  const tokenMarkerIdx = modified.indexOf(tokenMarker);
                  if (tokenMarkerIdx !== -1) {
                    let tSep = modified.indexOf('\r\n\r\n', tokenMarkerIdx);
                    let tSepLen = 4;
                    if (tSep === -1) { tSep = modified.indexOf('\n\n', tokenMarkerIdx); tSepLen = 2; }
                    if (tSep !== -1) {
                      const tValStart = tSep + tSepLen;
                      let tValEnd = modified.indexOf('\r\n--', tValStart);
                      if (tValEnd === -1) tValEnd = modified.indexOf('\n--', tValStart);
                      if (tValEnd !== -1) {
                        const oldTokenVal = modified.substring(tValStart, tValEnd);
                        modified = modified.substring(0, tValStart) + tokenFieldVal + modified.substring(tValEnd);
                        console.log('[PO Bridge] "token" field: old ' + oldTokenVal.length + ' chars → injected ' + (solvedV3Token ? 'V3' : 'fallback') + ' token ' + tokenFieldVal.length + ' chars');
                      }
                    }
                  }
                } else {
                  console.log('[PO Bridge] Could not find boundary after g-recaptcha-response value');
                }
              } else {
                console.log('[PO Bridge] Could not find blank line after g-recaptcha-response header');
              }
            }
            // URL-encoded fallback: key=value&
            else if (loginPostBody.includes('g-recaptcha-response=')) {
              modified = loginPostBody.replace(
                /g-recaptcha-response=[^&]*/,
                'g-recaptcha-response=' + encodeURIComponent(solvedToken)
              );
              injectedFormat = 'urlencoded';
            }

            if (injectedFormat) {
              console.log('[PO Bridge] INJECTED solved token (' + injectedFormat + '), ' + solvedToken.length + ' chars replacing old value');
              req.continue({ postData: modified }).catch(() => {});
              return;
            } else {
              console.log('[PO Bridge] WARNING: g-recaptcha-response found but regex did not match');
            }
          } catch (e) {
            console.log('[PO Bridge] Token injection error:', e.message);
          }
        }
      }
      req.continue().catch(() => {}); // interception may be disabled after navigation
    });

    // Also capture the login response
    page.on('response', async (res) => {
      const url = res.url();
      if (url === loginPostUrl || (res.request().method() === 'POST' && (url.includes('login') || url.includes('auth')))) {
        try {
          const text = await res.text();
          loginResponseBody = text.substring(0, 500);
          console.log('[PO Bridge] LOGIN response status:', res.status());
          console.log('[PO Bridge] LOGIN response body:', loginResponseBody);
        } catch (e) {
          console.log('[PO Bridge] Could not read login response:', e.message);
        }
      }
    });

    // Find and click submit button
    const submitSelectors = [
      'button[type="submit"]',
      'form button',
      '.btn-green',
      '.login-btn',
      'button.btn',
      '[class*="login"] button',
      '[class*="submit"]',
      '[class*="sign-in"]',
    ];

    let submitted = false;
    for (const sel of submitSelectors) {
      const btn = await targetFrame.$(sel);
      if (btn) {
        await btn.click();
        submitted = true;
        console.log('[PO Bridge] Submit clicked with:', sel);
        break;
      }
    }

    if (!submitted) {
      // Fallback: press Enter
      await page.keyboard.press('Enter');
      console.log('[PO Bridge] Submit via Enter key');
    }

    // Wait for navigation — PO may use AJAX login, so also poll URL changes
    console.log('[PO Bridge] Waiting for navigation after submit...');
    let navigated = false;
    try {
      await Promise.race([
        page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }).then(() => { navigated = true; }),
        page.waitForFunction(() => window.location.href.includes('/cabinet'), { timeout: 60000 }).then(() => { navigated = true; }),
      ]);
    } catch (e) {
      console.log('[PO Bridge] Navigation wait result:', e.message);
    }

    // Disable interception after login attempt
    try { await page.setRequestInterception(false); } catch(e) {}

    const afterUrl = page.url();
    console.log('[PO Bridge] URL after submit:', afterUrl, 'navigated:', navigated);

    // Check if we landed on cabinet (success)
    if (afterUrl.includes('/cabinet/') || afterUrl.includes('/cabinet')) {
      bridge.status = 'logged_in';
      bridge._captchaRetries = 0;
      console.log('[PO Bridge] Login SUCCESS — landed on cabinet');
      return { ok: true, status: 'logged_in' };
    }

    // Still on login page — check what went wrong
    const screenshot = await page.screenshot({ encoding: 'base64', type: 'jpeg', quality: 70 });

    // Check for ANY error or status messages on page
    const errorText = await page.evaluate(() => {
      // PO-specific error selectors
      const selectors = [
        '.error-message', '.alert-danger', '.form-error',
        '.login-error', '.auth-error', '.notification-error',
        '.toast-error', '[class*="error"]', '[class*="alert"]',
        '.modal-body', '.popup-content',
      ];
      for (const sel of selectors) {
        const el = document.querySelector(sel);
        if (el && el.textContent.trim()) return el.textContent.trim().substring(0, 500);
      }
      return null;
    });
    console.log('[PO Bridge] Error text on page:', errorText || 'none');

    // Check if page content changed (maybe login form disappeared)
    const pageState = await page.evaluate(() => {
      return {
        hasLoginForm: !!document.querySelector('input[type="email"]'),
        hasPasswordField: !!document.querySelector('input[type="password"]'),
        hasCabinetLink: !!document.querySelector('[href*="cabinet"]'),
        bodyText: document.body?.innerText?.substring(0, 300) || '',
      };
    });
    console.log('[PO Bridge] Page state after submit:', JSON.stringify(pageState));

    if (errorText) {
      // Auto-retry on captcha failure (IP mismatch from rotating proxy)
      if (errorText.toLowerCase().includes('captcha') && (!bridge._captchaRetries || bridge._captchaRetries < 2)) {
        bridge._captchaRetries = (bridge._captchaRetries || 0) + 1;
        console.log(`[PO Bridge] Captcha failed, auto-retry #${bridge._captchaRetries}...`);
        // Generate new sticky session for retry
        currentProxySessionId = 'po' + Date.now();
        let proxyUser = process.env.PROXY_COUNTRY
          ? `${process.env.PROXY_USER}__cr.${process.env.PROXY_COUNTRY}`
          : process.env.PROXY_USER;
        proxyUser += `__s.${currentProxySessionId}`;
        await page.authenticate({ username: proxyUser, password: process.env.PROXY_PASS });
        console.log('[PO Bridge] New proxy session:', currentProxySessionId);
        // Reload login page and retry
        await page.goto('https://pocketoption.com/en/login/', { waitUntil: 'domcontentloaded', timeout: 30000 });
        await new Promise(r => setTimeout(r, 2000));
        return submitCredentials(userId, email, password);
      }
      return { ok: false, error: 'login_error', message: errorText, screenshot };
    }

    // Detect captcha type for future auto-solving
    const captchaInfo = await page.evaluate(() => {
      const info = { type: 'unknown', siteKey: null, details: '' };
      // reCAPTCHA v2
      const recaptchaEl = document.querySelector('.g-recaptcha, [data-sitekey], iframe[src*="recaptcha"]');
      if (recaptchaEl) {
        info.type = 'recaptcha_v2';
        info.siteKey = recaptchaEl.getAttribute('data-sitekey') || '';
        if (!info.siteKey) {
          const iframe = document.querySelector('iframe[src*="recaptcha"]');
          if (iframe) {
            const match = iframe.src.match(/k=([^&]+)/);
            info.siteKey = match ? match[1] : '';
          }
        }
      }
      // reCAPTCHA v3
      const v3Script = document.querySelector('script[src*="recaptcha/api.js?render="]');
      if (v3Script) {
        info.type = 'recaptcha_v3';
        const match = v3Script.src.match(/render=([^&]+)/);
        info.siteKey = match ? match[1] : '';
      }
      // hCaptcha
      const hcaptcha = document.querySelector('.h-captcha, [data-hcaptcha-sitekey], iframe[src*="hcaptcha"]');
      if (hcaptcha) {
        info.type = 'hcaptcha';
        info.siteKey = hcaptcha.getAttribute('data-sitekey') || hcaptcha.getAttribute('data-hcaptcha-sitekey') || '';
      }
      // Cloudflare Turnstile
      const turnstile = document.querySelector('.cf-turnstile, [data-sitekey]');
      if (turnstile && !recaptchaEl) {
        info.type = 'turnstile';
        info.siteKey = turnstile.getAttribute('data-sitekey') || '';
      }
      // Any captcha-related elements
      const allCaptchaEls = document.querySelectorAll('[class*="captcha"], [id*="captcha"], iframe[src*="captcha"]');
      info.details = Array.from(allCaptchaEls).map(el => `${el.tagName}.${el.className?.substring(0,60)}#${el.id||''}`).join('; ');
      return info;
    });
    console.log('[PO Bridge] Captcha info:', JSON.stringify(captchaInfo));

    bridge.status = 'captcha_needed';
    return { ok: false, error: 'captcha_needed', screenshot, status: 'captcha_needed', captchaInfo, captchaStatus };

  } catch (err) {
    const screenshot = await page.screenshot({ encoding: 'base64', type: 'jpeg', quality: 70 }).catch(() => null);
    return { ok: false, error: 'submit_error', message: err.message, screenshot };
  }
}

/**
 * After successful login, extract SSID from WebSocket traffic.
 * Navigates to cabinet/demo trading to trigger WS connection.
 */
async function extractSSID(userId) {
  console.log('[extractSSID] Starting for user:', userId);
  const bridge = activeBridges.get(userId);
  if (!bridge || bridge.status !== 'logged_in') {
    console.log('[extractSSID] Not logged in, status:', bridge?.status);
    return { ok: false, error: 'not_logged_in' };
  }

  const { page } = bridge;
  console.log('[extractSSID] Current URL:', page.url());

  return new Promise(async (resolve) => {
    let resolved = false;
    const timeout = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        console.log(`[extractSSID] TIMEOUT — no SSID captured within 60s. Sent: ${frameCount}, Recv: ${recvCount}`);
        resolve({ ok: false, error: 'ssid_timeout', message: 'Could not capture SSID within 60s' });
      }
    }, 60000);

    // Listen for WebSocket frames via CDP
    let client;
    try {
      client = await page.createCDPSession();
      await client.send('Network.enable');
      console.log('[extractSSID] CDP session created, Network.enable sent');
    } catch (cdpErr) {
      console.error('[extractSSID] CDP session error:', cdpErr.message);
      clearTimeout(timeout);
      resolved = true;
      resolve({ ok: false, error: 'cdp_error', message: cdpErr.message });
      return;
    }

    let frameCount = 0;
    client.on('Network.webSocketFrameSent', ({ response }) => {
      frameCount++;
      const data = response.payloadData;
      // Log first 20 sent frames + any containing auth keywords
      if (frameCount <= 20 || (data && (data.includes('"auth"') || data.includes('"session"') || data.includes('"ssid"') || data.includes('"token"')))) {
        const preview = typeof data === 'string' ? data.substring(0, 200) : '(binary)';
        console.log(`[extractSSID] SENT #${frameCount}:`, preview);
      }
      if (resolved) return;
      try {
        // Check for BOTH "session" and "ssid" in sent frames
        if (data && (data.includes('"session"') || data.includes('"ssid"'))) {
          const match = data.match(/"(?:session|ssid)"\s*:\s*"([a-zA-Z0-9]+)"/);
          if (match) {
            resolved = true;
            clearTimeout(timeout);

            const ssid = match[1];
            const isDemo = data.includes('"isDemo":1') || data.includes('"isDemo": 1') || data.includes('demo');
            const uidMatch = data.match(/"uid"\s*:\s*(\d+)/);
            const poUid = uidMatch ? uidMatch[1] : null;
            console.log('[extractSSID] SSID captured from SENT frame:', ssid.substring(0, 8) + '...', 'isDemo:', isDemo, 'uid:', poUid);

            page.cookies().then(c => JSON.stringify(c)).catch(() => '[]').then(cookieStr => {
              saveSession(userId, ssid, cookieStr, isDemo, poUid).then(() => {
                bridge.status = 'connected';
                bridge.ssid = ssid;
                console.log('[extractSSID] Session saved to DB');
                resolve({ ok: true, ssid, isDemo, status: 'connected' });
              }).catch(e => {
                console.error('[extractSSID] saveSession error:', e.message);
                resolve({ ok: false, error: 'save_error', message: e.message });
              });
            });
          }
        }
      } catch (e) {
        console.error('[extractSSID] Frame parse error:', e.message);
      }
    });

    let recvCount = 0;
    client.on('Network.webSocketFrameReceived', ({ response }) => {
      recvCount++;
      const data = response.payloadData;
      // Log first 20 recv frames + any containing auth keywords
      if (recvCount <= 20 || (data && (data.includes('"auth"') || data.includes('"session"') || data.includes('"ssid"') || data.includes('"uid"') || data.includes('"successauth"')))) {
        const preview = typeof data === 'string' ? data.substring(0, 200) : '(binary)';
        console.log(`[extractSSID] RECV #${recvCount}:`, preview);
      }
      if (resolved) return;
      try {
        // Check for BOTH "ssid" and "session" in received frames
        if (data && (data.includes('"ssid"') || data.includes('"session"'))) {
          const match = data.match(/"(?:ssid|session)"\s*:\s*"([a-zA-Z0-9]+)"/);
          if (match) {
            resolved = true;
            clearTimeout(timeout);

            const ssid = match[1];
            const uidMatch2 = data.match(/"uid"\s*:\s*(\d+)/);
            const poUid2 = uidMatch2 ? uidMatch2[1] : null;
            console.log('[extractSSID] SSID captured from RECEIVED frame:', ssid.substring(0, 8) + '....', 'uid:', poUid2);
            page.cookies().then(c => {
              saveSession(userId, ssid, JSON.stringify(c), true, poUid2).then(() => {
                bridge.status = 'connected';
                bridge.ssid = ssid;
                console.log('[extractSSID] Session saved to DB (from received frame)');
                resolve({ ok: true, ssid, isDemo: true, status: 'connected' });
              }).catch(e => {
                console.error('[extractSSID] saveSession error:', e.message);
                resolve({ ok: false, error: 'save_error', message: e.message });
              });
            });
          }
        }
      } catch (e) {
        console.error('[extractSSID] Received frame parse error:', e.message);
      }
    });

    // Also listen for WS creation events for debugging
    client.on('Network.webSocketCreated', ({ url }) => {
      console.log('[extractSSID] WebSocket CREATED:', url);
    });
    client.on('Network.webSocketClosed', () => {
      console.log('[extractSSID] WebSocket CLOSED');
    });
    client.on('Network.webSocketFrameError', ({ errorMessage }) => {
      console.log('[extractSSID] WebSocket FRAME ERROR:', errorMessage);
    });

    // Navigate to quick-high-low (triggers WS connection)
    // Use 'domcontentloaded' instead of 'networkidle0' — WS keeps network active forever
    console.log('[extractSSID] Navigating to demo trading page...');
    try {
      await page.goto('https://pocketoption.com/en/cabinet/demo-quick-high-low/', {
        waitUntil: 'domcontentloaded',
        timeout: 60000,
      });
      console.log('[extractSSID] Navigation complete, URL:', page.url());
    } catch (e) {
      console.log('[extractSSID] Navigation error (may be ok):', e.message, 'resolved:', resolved);
      // Even if navigation "fails", WS might have connected
    }

    // If not resolved yet, wait a bit more for WS frames
    if (!resolved) {
      console.log('[extractSSID] Page loaded, waiting for WS auth frames...');
      await new Promise(r => setTimeout(r, 10000));
      if (!resolved) {
        console.log('[extractSSID] Still no SSID after extra wait, checking page state...');
        try {
          const wsCount = await page.evaluate(() => {
            return window.performance ? window.performance.getEntriesByType('resource').filter(r => r.initiatorType === 'websocket' || r.name.includes('socket.io')).length : -1;
          });
          console.log('[extractSSID] WS-related resources on page:', wsCount);
        } catch (e) {
          console.log('[extractSSID] Could not check page state:', e.message);
        }
      }
    }
  });
}

/**
 * Save PO session to database
 */
async function saveSession(userId, ssid, cookies, isDemo, poUid) {
  await query(`
    INSERT INTO po_sessions (user_id, ssid, cookies, is_demo, po_uid, connected_at, last_active, status)
    VALUES ($1, $2, $3, $4, $5, NOW(), NOW(), 'active')
    ON CONFLICT(user_id) DO UPDATE SET
      ssid = EXCLUDED.ssid,
      cookies = EXCLUDED.cookies,
      is_demo = EXCLUDED.is_demo,
      po_uid = COALESCE(EXCLUDED.po_uid, po_sessions.po_uid),
      connected_at = NOW(),
      last_active = NOW(),
      status = 'active'
  `, [userId, ssid, cookies, isDemo, poUid || null]);
}

/**
 * Get stored SSID for user
 */
async function getStoredSession(userId) {
  return getOne(
    "SELECT ssid, po_uid, is_demo, status, last_active FROM po_sessions WHERE user_id = $1 AND status = 'active'",
    [userId]
  );
}

/**
 * Close Puppeteer bridge for a user
 */
async function closeBridge(userId) {
  const bridge = activeBridges.get(userId);
  if (bridge) {
    try {
      if (bridge.browser) await bridge.browser.close();
    } catch (e) {}
    activeBridges.delete(userId);
  }
}

/**
 * Close all bridges (for graceful shutdown)
 */
async function closeAll() {
  for (const [userId] of activeBridges) {
    await closeBridge(userId);
  }
}

module.exports = {
  startLogin,
  submitCredentials,
  extractSSID,
  getStoredSession,
  closeBridge,
  closeAll,
  directHttpLogin,
};
