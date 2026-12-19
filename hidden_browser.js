// Chromium background helper process. Target web pages run without Node.js integration.
const { app, BrowserWindow, session } = require('electron');
const readline = require('readline');
const crypto = require('crypto');

if (process.env.CRUNCHY_LOCAL_USER_DATA) app.setPath('userData', process.env.CRUNCHY_LOCAL_USER_DATA);
app.commandLine.appendSwitch('js-flags', '--max-old-space-size=512');
app.setName('Crunchy Local Background');
app.on('window-all-closed', () => {});

const WINDOW_IDLE_MS = 2 * 60 * 1000;
const PROCESS_IDLE_MS = 5 * 60 * 1000;
const WINDOW_MAX_AGE_MS = 30 * 60 * 1000;
const WINDOW_MAX_REQUESTS = 100;

let window;
let queue = Promise.resolve();
let activePartition = '';
let activeSession = null;
let windowCreatedAt = 0;
let windowRequests = 0;
let lastActivity = Date.now();
let pending = 0;
let inFlight = 0;
const configuredPartitions = new Set();

function destroyApiWindow() {
  if (window) {
    if (!window.isDestroyed()) window.destroy();
    window = null;
  }
  const prevSession = activeSession;
  activeSession = null;
  activePartition = '';
  windowCreatedAt = 0;
  windowRequests = 0;
  if (prevSession) prevSession.clearCache().catch(() => {});
}

function destroyLogin(id, entry) {
  logins.delete(id);
  if (!entry) return;
  if (entry.window && !entry.window.isDestroyed()) entry.window.destroy();
  if (entry.session) {
    entry.session.clearCache().catch(() => {});
    entry.session.clearStorageData().catch(() => {});
  }
}

async function handle(job) {
  if (!job || typeof job.id !== 'string' || !job.cookie || !job.script || !job.options) {
    throw new Error('Invalid background browser request.');
  }
  const partition = 'crunchy-local-' + crypto.createHash('sha256').update(String(job.options.deviceId)).digest('hex').slice(0, 24);
  const browserSession = session.fromPartition(partition);
  if (!configuredPartitions.has(partition)) {
    configuredPartitions.add(partition);
    browserSession.webRequest.onBeforeRequest((details, callback) => {
      callback(details.resourceType === 'media' ? { cancel: true } : {});
    });
  }
  if (job.cookie) await browserSession.cookies.set({
    url: 'https://www.crunchyroll.com/', name: 'etp_rt', value: job.cookie,
    domain: '.crunchyroll.com', path: '/', secure: true, httpOnly: true,
  });
  const expired = window && (Date.now() - windowCreatedAt > WINDOW_MAX_AGE_MS || windowRequests >= WINDOW_MAX_REQUESTS);
  if (window && !window.isDestroyed() && (activePartition !== partition || expired)) {
    destroyApiWindow();
  }
  if (!window || window.isDestroyed()) {
    activePartition = partition;
    activeSession = browserSession;
    windowCreatedAt = Date.now();
    windowRequests = 0;
    window = new BrowserWindow({
      show: false, width: 820, height: 560, paintWhenInitiallyHidden: false,
      webPreferences: {
        partition, backgroundThrottling: true, contextIsolation: true,
        nodeIntegration: false, sandbox: true,
      },
    });
    window.webContents.setAudioMuted(true);
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.setUserAgent(window.webContents.getUserAgent().replace(/ Electron\/[^ ]+/, ''));
    window.webContents.on('render-process-gone', () => destroyApiWindow());
  }
  windowRequests += 1;
  let timer;
  let timedOut = false;
  try { return await Promise.race([
    (async () => {
      if (!window.webContents.getURL().startsWith('https://www.crunchyroll.com/')) {
        await window.loadURL('https://www.crunchyroll.com/');
      }
      return window.webContents.executeJavaScript(`(${job.script})(${JSON.stringify(job.options)})`, true);
    })(),
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new Error('Crunchyroll request timed out.'));
      }, 35000);
    }),
  ]); } catch (error) {
    if (timedOut) destroyApiWindow();
    throw error;
  } finally { clearTimeout(timer); }
}

// Interactive authentication session streamed to the client without persisting credentials to disk.
const logins = new Map();
function trustedLoginURL(url) {
  try { const u = new URL(url); return u.protocol === 'https:' && (u.hostname === 'crunchyroll.com' || u.hostname.endsWith('.crunchyroll.com')); }
  catch { return false; }
}
async function remoteLogin(job) {
  const now = Date.now();
  for (const [id, entry] of logins) {
    if (now > entry.expires || entry.window.isDestroyed()) destroyLogin(id, entry);
  }
  let entry = logins.get(job.owner);
  if (job.action === 'login_cancel') {
    if (entry) destroyLogin(job.owner, entry);
    return {status: 'closed'};
  }
  if (job.action === 'login_start') {
    if (entry) destroyLogin(job.owner, entry);
    if (logins.size >= 3) throw Error('Other sign-in windows are currently open. Try again in a few minutes.');
    const partition = 'login-' + crypto.randomUUID();
    const browserSession = session.fromPartition(partition);
    const loginWindow = new BrowserWindow({show:false,width:390,height:680,useContentSize:true,paintWhenInitiallyHidden:true,
      webPreferences:{partition,backgroundThrottling:false,contextIsolation:true,nodeIntegration:false,sandbox:true}});
    loginWindow.webContents.setWindowOpenHandler(() => ({action:'deny'}));
    loginWindow.webContents.on('will-navigate', (event, url) => { if (!trustedLoginURL(url)) event.preventDefault(); });
    loginWindow.webContents.on('will-redirect', (event, url) => { if (!trustedLoginURL(url)) event.preventDefault(); });
    entry = {window:loginWindow,session:browserSession,created:now,expires:now+300000,error:''};
    logins.set(job.owner,entry);
    // Allow the UI to poll even while the official login page is loading.
    loginWindow.loadURL('https://www.crunchyroll.com/login').catch(() => {entry.error='Could not load official Crunchyroll sign-in.';});
    return {status:'waiting'};
  }
  if (!entry) throw Error('Sign-in expired. Open sign-in again.');
  const web = entry.window.webContents;
  const action = job.input || {};
  if (job.action === 'login_input') {
    if (action.type === 'click') {
      const x = Math.max(0,Math.min(389,Math.round(Number(action.x)||0)));
      const y = Math.max(0,Math.min(679,Math.round(Number(action.y)||0)));
      web.sendInputEvent({type:'mouseDown',x,y,button:'left',clickCount:1});
      web.sendInputEvent({type:'mouseUp',x,y,button:'left',clickCount:1});
    } else if (action.type === 'text' && typeof action.text === 'string' && action.text.length <= 1024) {
      web.insertText(action.text);
    } else if (action.type === 'credentials') {
      if (typeof action.email !== 'string' || typeof action.password !== 'string' ||
          !action.email || action.email.length > 320 || !action.password || action.password.length > 1024 ||
          !trustedLoginURL(web.getURL())) throw Error('Invalid sign-in form data.');
      const filled = await web.executeJavaScript(`(() => {
        const values = ${JSON.stringify({email:action.email,password:action.password})};
        const visible = element => element && element.getClientRects().length && !element.disabled;
        const inputs = [...document.querySelectorAll('input')].filter(visible);
        const password = inputs.find(input => input.type === 'password');
        const email = inputs.find(input => input.type === 'email' || input.autocomplete === 'username' || /email/i.test(input.name+' '+input.id))
          || inputs.find(input => input.type === 'text');
        if (!email || !password) return false;
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;
        for (const [input,value] of [[email,values.email],[password,values.password]]) {
          input.focus();setter.call(input,value);
          input.dispatchEvent(new Event('input',{bubbles:true}));
          input.dispatchEvent(new Event('change',{bubbles:true}));input.blur();
        }
        return true;
      })()`);
      if (!filled) throw Error('The official page is not ready. Open verification and wait for it to load.');
      // Run in a separate task so controlled inputs can render their new state.
      const submitted = await web.executeJavaScript(`(() => {
        const password = [...document.querySelectorAll('input[type=password]')].find(e=>e.getClientRects().length);
        const form = password?.closest('form');
        const scope = form || document;
        const button = [...scope.querySelectorAll('button,input[type=submit]')].find(e =>
          e.getClientRects().length && !e.disabled && (e.type==='submit' || /^(log\\s*in|sign\\s*in)$/i.test(e.textContent.trim())));
        if (!button) return false;
        button.click();return true;
      })()`);
      if (!submitted) throw Error('The sign-in button is unavailable. Open verification.');
      entry.submitted = Date.now();
    } else if (action.type === 'key' && ['Backspace','Enter','Tab','ArrowLeft','ArrowRight'].includes(action.key)) {
      web.sendInputEvent({type:'keyDown',keyCode:action.key});web.sendInputEvent({type:'keyUp',keyCode:action.key});
    } else if (action.type === 'scroll') {
      web.sendInputEvent({type:'mouseWheel',x:195,y:340,deltaX:0,deltaY:Math.max(-500,Math.min(500,Number(action.delta)||0))});
    } else throw Error('Unsupported sign-in action.');
    return {status:'waiting'};
  }
  const cookies = await entry.session.cookies.get({url:'https://www.crunchyroll.com/',name:'etp_rt'});
  if (cookies[0]?.value) {
    const cookie = cookies[0].value;
    destroyLogin(job.owner, entry);
    return {status:'connected',cookie};
  }
  if (entry.error) throw Error(entry.error);
  const needsInteraction = await web.executeJavaScript(`(() => {
    if (/just a moment|security verification/i.test(document.title)) return true;
    return [...document.querySelectorAll('iframe')].some(e => e.getClientRects().length &&
      /challenges.cloudflare|captcha/i.test(e.src+' '+e.title));
  })()`);
  const delayed = entry.submitted && Date.now() - entry.submitted > 12000;
  if (!job.input?.show) return {status:needsInteraction || delayed ? 'interaction' : 'waiting'};
  let image;
  try { image = await web.capturePage(); }
  catch (error) {
    // Chromium may not have a compositor frame immediately after loadURL.
    if (Date.now() - entry.created < 10000) return {status:'waiting'};
    throw error;
  }
  if (image.isEmpty()) return {status:'waiting'};
  return {status:needsInteraction || delayed ? 'interaction' : 'waiting',image:image.toDataURL(),width:390,height:680};
}
setInterval(() => {
  const now = Date.now();
  for (const [id, entry] of logins) {
    if (now > entry.expires || entry.window.isDestroyed()) destroyLogin(id, entry);
  }
  if (inFlight === 0 && pending === 0) {
    if (window && now - lastActivity >= WINDOW_IDLE_MS) destroyApiWindow();
    if (!window && logins.size === 0 && now - lastActivity >= PROCESS_IDLE_MS) app.quit();
  }
},15000).unref();

app.whenReady().then(() => {
  const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  lines.on('line', (line) => {
    pending += 1;
    queue = queue.then(async () => {
      pending -= 1;
      inFlight += 1;
      lastActivity = Date.now();
      let id = '';
      try {
        const job = JSON.parse(line);
        id = job.id || '';
        const result = job.action?.startsWith('login_') ? await remoteLogin(job) : await handle(job);
        process.stdout.write(JSON.stringify({ id, result }) + '\n');
      } catch (error) {
        process.stdout.write(JSON.stringify({ id, error: String(error.message || error).slice(0, 240) }) + '\n');
      } finally {
        inFlight -= 1;
        lastActivity = Date.now();
      }
    });
  });
  lines.on('close', () => app.quit());
}).catch((error) => {
  process.stdout.write(JSON.stringify({ error: String(error) }) + '\n');
  app.quit();
});
