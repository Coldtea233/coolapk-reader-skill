import { spawn } from 'node:child_process';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';

const demo = 'https://coolapk-desktop-latest.onrender.com';
const postId = /^[1-9]\d{0,19}$/;
const usage = [
  'node scripts/coolapk.mjs search "keywords" [--limit 8]',
  'node scripts/coolapk.mjs read <id-or-link> [--limit 10]',
  'node scripts/coolapk.mjs <status|search|read|comments> [input] --source bridge',
].join('\n');

function parsePost(value) {
  if (postId.test(value)) return value;
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Provide a Coolapk feed ID or share URL.');
  }
  const appId = /^\/([1-9]\d{0,19})\/?$/.exec(url.pathname)?.[1];
  if (url.protocol === 'coolmarket:' && url.hostname === 'feed' && appId) return appId;
  const hosts = ['www.coolapk.com', 'coolapk.com', 'm.coolapk.com', new URL(demo).hostname];
  const id = /^\/feed\/([^/]+)\/?$/.exec(url.pathname)?.[1];
  if (!['https:', 'http:', 'coolmarket:'].includes(url.protocol)
      || !hosts.includes(url.hostname) || !postId.test(id ?? '')) {
    throw new Error('Link does not identify a supported Coolapk post.');
  }
  return id;
}

function numberOption(value, name, min, max = 100) {
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < min || number > max) {
    throw new Error(`--${name} must be an integer between ${min} and ${max}.`);
  }
  return number;
}

function links(id) {
  return { id, url: `https://www.coolapk.com/feed/${id}`, web_url: `${demo}/feed/${id}` };
}

async function queryBridge(command, input, options) {
  const file = process.env.COOLAPK_BRIDGE_FILE
    || (process.env.APPDATA && join(process.env.APPDATA, 'com.coolapk.desktop', 'agent-bridge.json'));
  if (!file) throw new Error('Set COOLAPK_BRIDGE_FILE to the local Agent Bridge connection file.');

  let connection;
  try {
    connection = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('Agent Bridge connection file unavailable. Check that the desktop app is running and the bridge is enabled.');
  }
  const { port, socketPath, token, transport } = connection;
  const tcp = transport === 'tcp' && Number.isInteger(port) && port > 0 && port <= 65_535;
  const uds = transport === 'uds' && typeof socketPath === 'string'
    && socketPath.startsWith('/') && socketPath.endsWith('/agent-bridge.sock');
  if (!(tcp || uds) || typeof token !== 'string' || !/^[A-Za-z0-9._~-]+$/.test(token)) {
    throw new Error('Agent Bridge connection file does not describe an authenticated loopback endpoint.');
  }
  const id = command === 'read' || command === 'comments' ? parsePost(input) : null;
  const paths = {
    status: '/v1/health',
    search: '/v1/search',
    read: `/v1/feed/${id}`,
    comments: `/v1/feed/${id}/replies`,
  };
  const query = new URLSearchParams();
  if (command === 'search') {
    query.set('q', input);
    query.set('type', 'feed');
  }
  if (command === 'search' || command === 'comments') {
    query.set('page', options.page);
  }
  if (command === 'comments') query.set('listType', 'lastupdate_desc');
  const path = `${paths[command]}${query.size ? `?${query}` : ''}`;
  const reply = await new Promise((resolve, reject) => {
    const request = get({
      ...(tcp ? { hostname: '127.0.0.1', port } : { socketPath }),
      path,
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30_000),
    }, async response => {
      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error(`Agent Bridge returned HTTP ${response.statusCode}.`));
        return;
      }
      try {
        const chunks = [];
        for await (const chunk of response) chunks.push(chunk);
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('Agent Bridge did not return complete JSON.'));
      }
    });
    request.once('error', () => {
      reject(new Error('Agent Bridge request failed. Check that the local desktop app is running.'));
    });
  });
  if (Array.isArray(reply.data) && (command === 'search' || command === 'comments')) {
    const returned = reply.data.length;
    reply.data = reply.data.slice(0, options.limit);
    return { source: 'local_bridge', ...(id && links(id)), returned_before_limit: returned, response: reply };
  }
  return { source: 'local_bridge', ...(id && links(id)), response: reply };
}

async function findBrowser() {
  if (process.env.COOLAPK_BROWSER) {
    await access(process.env.COOLAPK_BROWSER);
    return process.env.COOLAPK_BROWSER;
  }
  const windowsBrowsers = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]
    .filter(Boolean)
    .flatMap(root => [
      join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    ]);
  const candidates = process.platform === 'win32' ? windowsBrowsers : [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge',
    '/snap/bin/chromium',
  ];
  return await Promise.any(candidates.map(async path => {
    await access(path);
    return path;
  })).catch(() => {
    throw new Error('Chrome, Edge, or Chromium not found. Set COOLAPK_BROWSER to its executable path.');
  });
}

async function poll(check, timeout, message) {
  const deadline = Date.now() + timeout;
  do {
    const value = await check();
    if (value) return value;
    await sleep(250);
  } while (Date.now() < deadline);
  throw new Error(message);
}

async function openPageSocket(profile, child) {
  const port = await poll(async () => {
    if (child.exitCode !== null) throw new Error('The browser exited before opening its local connection.');
    try {
      const contents = await readFile(join(profile, 'DevToolsActivePort'), 'utf8');
      const [value] = contents.split(/\r?\n/, 1);
      return /^\d+$/.test(value) && value;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return null;
    }
  }, 12_000, 'The browser did not open a local connection.');
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5_000) });
  const page = (await response.json()).find(target => target.type === 'page');
  if (!page?.webSocketDebuggerUrl) throw new Error('No browser page was available.');
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  try {
    await poll(() => {
      if (socket.readyState >= WebSocket.CLOSING) throw new Error('The browser connection closed.');
      return socket.readyState === WebSocket.OPEN;
    }, 5_000, 'The browser connection timed out.');
  } catch (error) {
    socket.close();
    throw error;
  }
  return socket;
}

function devtools(socket) {
  let nextId = 0;
  return (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const cleanup = () => {
      clearTimeout(timeout);
      socket.removeEventListener('message', onMessage);
      socket.removeEventListener('close', onClose);
    };
    const onClose = () => {
      cleanup();
      reject(new Error('The browser connection closed.'));
    };
    const onMessage = event => {
      const reply = JSON.parse(event.data);
      if (reply.id !== id) return;
      cleanup();
      if (reply.error) reject(new Error(reply.error.message));
      else resolve(reply.result);
    };
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error('The browser did not respond.'));
    }, 5_000);
    socket.addEventListener('message', onMessage);
    socket.addEventListener('close', onClose);
    try {
      socket.send(JSON.stringify({ id, method, params }));
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}

function readPage(command, id, limit) {
  const text = (root, selector) => root.querySelector(selector)?.innerText.trim() ?? '';
  const preview = card => {
    const template = document.createElement('template');
    template.innerHTML = card.dataset.feedText ?? '';
    template.content.querySelectorAll('br').forEach(br => br.replaceWith('\n'));
    return (template.content.textContent ?? '').trim().slice(0, 600);
  };
  const search = document.querySelector('.search-results-section');
  const detail = document.querySelector('.feed-detail-shell');

  if (command === 'search' && search) {
    const cards = [...search.querySelectorAll('article[data-feed-id]')];
    const seen = new Set();
    const items = [];
    for (const card of cards) {
      const feedId = card.dataset.feedId;
      if (!/^[1-9]\d{0,19}$/.test(feedId) || seen.has(feedId)) continue;
      seen.add(feedId);
      items.push({
        id: feedId,
        title: text(card, '.feed-title'),
        author: text(card, '.feed-header .username'),
        preview: preview(card) || text(card, '.feed-body').slice(0, 600),
      });
      if (items.length === limit) break;
    }
    if (items.length) return { status: 'ok', items };
    const state = text(search, '.empty-wrapper');
    if (state.includes('未搜索到相关结果')) return { status: 'no_results', items: [] };
    if (state.includes('搜索失败')) return { status: 'unavailable', detail: state };
  }

  if (command === 'read' && detail) {
    const card = detail.querySelector(`article[data-feed-id="${id}"]`);
    if (!card) {
      const state = detail.innerText.trim();
      if (/原动态加载失败|原动态不存在/.test(state)) return { status: 'unavailable', detail: state };
      return null;
    }
    const content = card.querySelector('.feed-body, .official-rating-detail-body');
    const title = text(card, '.feed-title');
    const body = content?.innerText.trim() || preview(card);
    let images = [];
    try {
      images = JSON.parse(card.dataset.feedImages ?? '[]').filter(value => /^https?:\/\//i.test(value));
    } catch {
      // Older versions may omit image metadata.
    }
    if (!body && !title && images.length === 0) return null;
    const expand = card.querySelector('.feed-content-wrapper > .expand-btn');
    if (expand?.disabled && expand.innerText.includes('正在加载全文')) return null;
    if (expand && !expand.disabled && expand.innerText.trim() === '展开全文'
        && !expand.dataset.coolapkReaderClicked) {
      expand.dataset.coolapkReaderClicked = 'true';
      expand.click();
      return null;
    }
    let commentsStatus = 'not_requested';
    const comments = [];
    if (limit) {
      const section = detail.querySelector('.feed-comment-section');
      if (section?.querySelector('.comment-loading')) return null;
      for (const row of section?.querySelectorAll('.comment-row, .sub-reply-row') ?? []) {
        const commentId = row.dataset.contextCommentId;
        if (!commentId) continue;
        const parent = row.matches('.sub-reply-row') ? row.closest('.comment-row') : null;
        comments.push({
          id: commentId,
          ...(parent && { parent_id: parent.dataset.contextCommentId }),
          author: row.dataset.commentUsername ?? '',
          text: row.dataset.commentText ?? '',
        });
        if (comments.length === limit) break;
      }
      commentsStatus = comments.length ? 'visible_sample' : section?.querySelector('.comment-empty')
        ? 'none_reported' : 'unavailable';
    }
    return {
      status: 'ok',
      title,
      author: text(card, '.feed-header .username'),
      date_label: text(card, '.feed-header .dateline'),
      body,
      body_status: !body ? 'no_text' : !content || expand || /查看更多|查看全文/.test(body.slice(-50))
        ? 'possibly_truncated' : 'displayed_detail',
      body_links: [...(content?.querySelectorAll('a[href]') ?? [])]
        .filter(link => /^https?:\/\//i.test(link.href) && link.getAttribute('href').trim())
        .map(link => ({ label: link.innerText.trim(), url: link.href })),
      images,
      comments_status: commentsStatus,
      comments,
    };
  }
  return null;
}

async function visitDemo(command, input, limit) {
  const id = command === 'read' ? parsePost(input) : null;
  const url = id ? links(id).web_url : `${demo}/search?${new URLSearchParams({ q: input, tab: 'feed' })}`;
  const browser = await findBrowser();
  const profile = await mkdtemp(join(tmpdir(), 'coolapk-reader-'));
  const child = spawn(browser, [
    '--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-extensions',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: 'ignore', windowsHide: true });
  let spawnError;
  child.once('error', error => { spawnError = error; });
  let socket;
  let send;
  try {
    socket = await openPageSocket(profile, child);
    send = devtools(socket);
    const navigation = await send('Page.navigate', { url });
    if (navigation.errorText) throw new Error(`Web demo navigation failed (${navigation.errorText}).`);
    const expression = `(${readPage.toString()})(${JSON.stringify(command)},${JSON.stringify(id)},${limit})`;
    let emptySince;
    const result = await poll(async () => {
      const evaluation = await send('Runtime.evaluate', { expression, returnByValue: true });
      if (evaluation.exceptionDetails) throw new Error('The web demo page could not be read.');
      const value = evaluation.result.value;
      // The demo renders its empty search state before the first request starts.
      if (value?.status === 'no_results') {
        emptySince ??= Date.now();
        return Date.now() - emptySince >= 2_000 ? value : null;
      }
      emptySince = undefined;
      return value;
    }, 40_000, 'The web demo did not load readable post or search content in time.');
    if (result.items) result.items = result.items.map(item => ({ ...item, ...links(item.id) }));
    return { source: 'public_web_demo', ...(id ? links(id) : { query: input, web_url: url }), ...result };
  } catch (error) {
    if (spawnError) throw new Error('Could not start the configured browser.');
    throw error;
  } finally {
    if (socket?.readyState === WebSocket.OPEN) await send?.('Browser.close').catch(() => {});
    socket?.close();
    if (child.pid && child.exitCode === null) {
      const closed = new Promise(resolve => child.once('close', resolve));
      child.kill();
      await Promise.race([closed, sleep(1_000, null, { ref: false })]);
    }
    await rm(profile, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
  }
}

try {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      source: { type: 'string', default: 'web' },
      limit: { type: 'string' },
      page: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log(usage);
  } else {
    const [command, rawInput, ...extra] = positionals;
    const input = rawInput?.trim();
    const bridge = values.source === 'bridge';
    const commands = bridge ? ['status', 'search', 'read', 'comments'] : ['search', 'read'];
    if (!['bridge', 'web'].includes(values.source) || !commands.includes(command)
        || (command === 'status' ? Boolean(rawInput) : !input) || extra.length) {
      throw new Error(usage);
    }
    if (values.page && !(bridge && ['search', 'comments'].includes(command))) {
      throw new Error('Pagination options are available through Agent Bridge.');
    }
    values.limit = numberOption(values.limit ?? (command === 'search' ? '8' : '10'),
      'limit', !bridge && command === 'read' ? 0 : 1);
    values.page = numberOption(values.page ?? '1', 'page', 1, Number.MAX_SAFE_INTEGER);
    const result = bridge ? await queryBridge(command, input, values) : await visitDemo(command, input, values.limit);
    console.log(JSON.stringify(result, null, 2));
    if (result.status === 'unavailable' || (result.response && result.response.code !== 200)) {
      process.exitCode = 1;
    }
  }
} catch (error) {
  console.error(JSON.stringify({ status: 'error', message: error.message }));
  process.exitCode = 1;
}
