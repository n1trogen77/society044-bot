const puppeteer = require('puppeteer');
const { execSync } = require('child_process');
const { query, getOne } = require('./db');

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
  // DataImpulse country targeting format: USERNAME__cr.XX (e.g. __cr.ru)
  if (process.env.PROXY_USER && process.env.PROXY_PASS) {
    const proxyUser = process.env.PROXY_COUNTRY
      ? `${process.env.PROXY_USER}__cr.${process.env.PROXY_COUNTRY}`
      : process.env.PROXY_USER;
    await page.authenticate({
      username: proxyUser,
      password: process.env.PROXY_PASS,
    });
    console.log('[PO Bridge] Proxy auth set, country:', process.env.PROXY_COUNTRY || 'any');
  }

  // Stealth: hide headless Chrome indicators (no external plugin needed)
  await page.evaluateOnNewDocument(() => {
    // Hide webdriver flag
    Object.defineProperty(navigator, 'webdriver', { get: () => false });
    // Fake plugins array
    Object.defineProperty(navigator, 'plugins', {
      get: () => [1, 2, 3, 4, 5],
    });
    // Fake languages
    Object.defineProperty(navigator, 'languages', {
      get: () => ['en-US', 'en', 'ru'],
    });
    // Hide chrome.runtime (headless detection)
    window.chrome = { runtime: {} };
    // Fake permissions query
    const origQuery = window.navigator.permissions?.query;
    if (origQuery) {
      window.navigator.permissions.query = (params) =>
        params.name === 'notifications'
          ? Promise.resolve({ state: Notification.permission })
          : origQuery(params);
    }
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

    // Wait for navigation or error
    await page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 90000 })
      .catch(() => {}); // May not navigate if captcha appears

    const afterUrl = page.url();

    // Check if we landed on cabinet (success)
    if (afterUrl.includes('/cabinet/') || afterUrl.includes('/cabinet')) {
      bridge.status = 'logged_in';
      return { ok: true, status: 'logged_in' };
    }

    // Still on login page — probably captcha or error
    const screenshot = await page.screenshot({ encoding: 'base64', type: 'jpeg', quality: 70 });

    // Check for error messages on page
    const errorText = await page.evaluate(() => {
      const el = document.querySelector('.error-message, .alert-danger, .form-error');
      return el ? el.textContent.trim() : null;
    });

    if (errorText) {
      return { ok: false, error: 'login_error', message: errorText, screenshot };
    }

    // Likely captcha
    bridge.status = 'captcha_needed';
    return { ok: false, error: 'captcha_needed', screenshot, status: 'captcha_needed' };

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
  const bridge = activeBridges.get(userId);
  if (!bridge || bridge.status !== 'logged_in') {
    return { ok: false, error: 'not_logged_in' };
  }

  const { page } = bridge;

  return new Promise(async (resolve) => {
    let resolved = false;
    const timeout = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        resolve({ ok: false, error: 'ssid_timeout', message: 'Could not capture SSID within 30s' });
      }
    }, 30000);

    // Listen for WebSocket frames via CDP
    const client = await page.createCDPSession();
    await client.send('Network.enable');

    client.on('Network.webSocketFrameSent', ({ response }) => {
      if (resolved) return;
      try {
        const data = response.payloadData;
        if (data && data.includes('"session"')) {
          const match = data.match(/"session"\s*:\s*"([a-zA-Z0-9]+)"/);
          if (match) {
            resolved = true;
            clearTimeout(timeout);

            const ssid = match[1];
            const isDemo = data.includes('"isDemo":1') || data.includes('"isDemo": 1');

            page.cookies().then(c => JSON.stringify(c)).catch(() => '[]').then(cookieStr => {
              saveSession(userId, ssid, cookieStr, isDemo).then(() => {
                bridge.status = 'connected';
                bridge.ssid = ssid;
                resolve({ ok: true, ssid, isDemo, status: 'connected' });
              });
            });
          }
        }
      } catch (e) {
        // Ignore parse errors
      }
    });

    client.on('Network.webSocketFrameReceived', ({ response }) => {
      if (resolved) return;
      try {
        const data = response.payloadData;
        if (data && data.includes('"ssid"')) {
          const match = data.match(/"ssid"\s*:\s*"([a-zA-Z0-9]+)"/);
          if (match) {
            resolved = true;
            clearTimeout(timeout);

            const ssid = match[1];
            page.cookies().then(c => {
              saveSession(userId, ssid, JSON.stringify(c), true).then(() => {
                bridge.status = 'connected';
                bridge.ssid = ssid;
                resolve({ ok: true, ssid, isDemo: true, status: 'connected' });
              });
            });
          }
        }
      } catch (e) {}
    });

    // Navigate to quick-high-low (triggers WS connection)
    try {
      await page.goto('https://pocketoption.com/en/cabinet/demo-quick-high-low/', {
        waitUntil: 'networkidle0',
        timeout: 90000,
      });
    } catch (e) {
      // Even if navigation "fails", WS might have connected
    }
  });
}

/**
 * Save PO session to database
 */
async function saveSession(userId, ssid, cookies, isDemo) {
  await query(`
    INSERT INTO po_sessions (user_id, ssid, cookies, is_demo, connected_at, last_active, status)
    VALUES ($1, $2, $3, $4, NOW(), NOW(), 'active')
    ON CONFLICT(user_id) DO UPDATE SET
      ssid = EXCLUDED.ssid,
      cookies = EXCLUDED.cookies,
      is_demo = EXCLUDED.is_demo,
      connected_at = NOW(),
      last_active = NOW(),
      status = 'active'
  `, [userId, ssid, cookies, isDemo]);
}

/**
 * Get stored SSID for user
 */
async function getStoredSession(userId) {
  return getOne(
    "SELECT ssid, is_demo, status, last_active FROM po_sessions WHERE user_id = $1 AND status = 'active'",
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
};
