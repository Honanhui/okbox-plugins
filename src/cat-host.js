/**
 * OKbox · 猫爪宿主 cat-host（异步版）
 * 依赖：本地 node-shim（events/stream/zlib/http/https/crypto/…）+ 宿主 5 个能力
 *      host.http（同步）/ host.file / host.crypto / host.log / host.storage
 * 入口契约：globalThis.__plugin = { init, home, category, search, detail, play }
 * 引擎侧已支持「入口返回 Promise」：脚本边界抽微任务直到落定，再把结果 JSON 化。
 */

var STATE = {
  settings: {},
  booted: false,
  error: '',
  sites: [],
  bundleBytes: 0,
  bundleMd5: '',
  fromCache: false,
  danmakuCache: {},
  respStore: {},
  respSeq: 0
};

/* 网盘登录不再由插件管理：用回订阅源自带的「配置中心」等站点完成网盘登录 */

/* 网盘类站点：播放要靠 credentials 解析直链 */
var PAN_KEYS = ['mypan', 'fake115share', 'pan123ziyuan', 'pan115', 'y115', 'uc'];

function readSettings() {
  var raw = '';
  try { raw = host.file.read('settings.json'); } catch (e) {}
  try { STATE.settings = raw ? JSON.parse(raw) : {}; } catch (e) { STATE.settings = {}; }
  return STATE.settings;
}

function setting(key, fallback) {
  var value = STATE.settings[key];
  if (value === undefined || value === null || String(value).length === 0) return fallback;
  return String(value);
}

function filledKeys() {
  var keys = [];
  for (var k in STATE.settings) {
    if (STATE.settings[k] !== undefined && STATE.settings[k] !== null && String(STATE.settings[k]).length > 0) keys.push(k);
  }
  return keys;
}

function httpGet(url, headers) {
  var reply = JSON.parse(host.http(JSON.stringify({ method: 'GET', url: url, headers: headers || {}, body: '' })));
  if (!reply || reply.ok !== true) throw new Error('HTTP ' + (reply ? reply.status : '?') + ' ' + url);
  return String(reply.body === undefined || reply.body === null ? '' : reply.body);
}

/* ---------- 订阅下载 / 校验 / 缓存 ---------- */
/* 不再内置任何默认订阅地址：未配置就明确报错，保持插件本体"无资源、无预置来源" */

/* base64：优先宿主能力，退回内置 Buffer */
function b64(s) {
  try { if (host.base64 && typeof host.base64.encode === 'function') return host.base64.encode(s); } catch (e) {}
  try { if (globalThis.Buffer) return globalThis.Buffer.from(s, 'utf8').toString('base64'); } catch (e) {}
  return '';
}

/* 拆 URL 里的 user:pass@ → 标准 Basic 认证头
   形如 http://wexfnw:wexfnw@cat.example.top/index.js.md5 */
function splitAuth(u) {
  var raw = String(u || '').trim();
  var m = /^(https?:\/\/)([^\/?#]+)@(.+)$/i.exec(raw);
  if (!m) return { url: raw, headers: {} };
  var info = m[2];
  var decoded = info;
  try { decoded = decodeURIComponent(info); } catch (e) { decoded = info; }
  var user = decoded;
  var pass = '';
  var colon = decoded.indexOf(':');
  if (colon >= 0) { user = decoded.slice(0, colon); pass = decoded.slice(colon + 1); }
  var token = b64(user + ':' + pass);
  return { url: m[1] + m[3], headers: token.length > 0 ? { 'Authorization': 'Basic ' + token } : {} };
}

/* 订阅地址：和 FantaPlayer 一样，一次只用一条；切换订阅用设置里的「历史订阅」点一下即可 */
function subEntries() {
  var raw = setting('subUrl', '').trim();
  if (raw.length === 0) throw new Error('还没有填写订阅地址：请到本插件的「设置」里填入猫爪源订阅地址（支持 http://用户:密码@主机 形式的 Basic 认证）');
  var parts = raw.split(/\r?\n|\|/);
  var first = '';
  for (var i = 0; i < parts.length; i++) {
    var t = parts[i].trim();
    if (t.length > 0) { first = t; break; }
  }
  if (parts.filter(function (p) { return p.trim().length > 0; }).length > 1) {
    throw new Error('订阅地址一次只能填一条（和 FantaPlayer 一样）。切换订阅：打开插件「设置」，点「历史订阅」里的一条即可');
  }
  return [first];
}

function entryToFetch(entry) {
  var auth = splitAuth(entry);
  var jsUrl = auth.url;
  if (jsUrl.toLowerCase().slice(-4) === '.md5') jsUrl = jsUrl.slice(0, jsUrl.length - 4);
  return { entry: entry, jsUrl: jsUrl, headers: auth.headers };
}

function fetchBundle() {
  var entries = subEntries();
  var errors = [];
  for (var e = 0; e < entries.length; e++) {
    var plan = entryToFetch(entries[e]);
    try {
      var code = fetchOne(plan);
      STATE.subUsed = plan.entry;
      STATE.subIndex = e;
      return code;
    } catch (err) {
      errors.push(String(err && err.message ? err.message : err));
      host.log('cat-host: 订阅[' + e + '] 失败 ' + errors[errors.length - 1]);
    }
  }
  throw new Error('所有订阅都不可用：' + errors.join('；'));
}

function fetchOne(plan) {
  var cacheName = 'cat-' + String(host.crypto.md5(plan.jsUrl)).slice(0, 10) + '.js';
  var cached = '';
  try { cached = host.file.read(cacheName) || ''; } catch (e) {}
  STATE.cacheName = cacheName;
  STATE.authUsed = Object.keys(plan.headers).length > 0;

  var want = '';
  try { want = String(httpGet(plan.jsUrl + '.md5', plan.headers)).trim().split(/\s+/)[0].toLowerCase(); } catch (e) {}
  var have = cached.length > 0 ? String(host.crypto.md5(cached)).toLowerCase() : '';
  if (cached.length > 0 && want.length > 0 && have === want) {
    STATE.fromCache = true;
    STATE.bundleBytes = cached.length;
    STATE.bundleMd5 = have;
    return cached;
  }

  var headers = { 'User-Agent': 'Mozilla/5.0', 'Accept': '*/*' };
  for (var k in plan.headers) headers[k] = plan.headers[k];
  var body = httpGet(plan.jsUrl, headers);
  if (body.length < 200000) throw new Error('订阅体积异常：' + body.length + ' 字节');
  try { host.file.write(cacheName, body); } catch (e) {}
  STATE.fromCache = false;
  STATE.bundleBytes = body.length;
  STATE.bundleMd5 = String(host.crypto.md5(body)).toLowerCase();
  return body;
}

/* ---------- 启动订阅 ---------- */
var SPIDER_PATTERN = 'e.spiders=n,e.decorate("panService"';
var SPIDER_PATCH = 'e.spiders=(globalThis.__okboxSpiders=n,globalThis.__okboxServer=e),e.decorate("panService"';

function collectSites() {
  var spiders = globalThis.__okboxSpiders || [];
  var sites = [];
  for (var i = 0; i < spiders.length; i++) {
    var site = spiders[i];
    if (!site || !site.meta) continue;
    var usable = typeof site.search === 'function' || typeof site.home === 'function' || typeof site.category === 'function';
    if (!usable) continue;
    sites.push(site);
  }
  return sites;
}

async function waitSpiders(maxMs) {
  // 网络请求已经异步化：站点注册发生在请求回调里，必须按「真实时间」轮询，
  // 不能只跑微任务（那样几毫秒就空转完了，订阅还没启动完）
  var limit = maxMs || 20000;
  var t0 = Date.now();
  while (Date.now() - t0 < limit) {
    var sites = collectSites();
    if (sites.length > 0) return sites;
    // 让出一帧：引擎的 settle 循环每轮推进 1ms，PC 上靠定时器真等
    await new Promise(function (res) { setTimeout(res, 15); });
  }
  return collectSites();
}

/* 把站点清单交给宿主：宿主读 plugins/data/<id>/sources.json，把每个站点铺进「选择视频源」 */
function writeSites(sites) {
  var arr = [];
  for (var i = 0; i < sites.length; i++) {
    var m = (sites[i] && sites[i].meta) || {};
    var k = String(m.key || '');
    if (k.length === 0) continue;
    arr.push({ key: k, name: String(m.name || k), remarks: '猫爪站点' });
  }
  if (arr.length === 0) return;
  try {
    host.file.write('sources.json', JSON.stringify(arr));
    host.log('cat-host: 站点清单已写出 ' + arr.length + ' 条');
  } catch (e) {
    host.log('cat-host: 写站点清单失败 ' + String(e && e.message || e));
  }
}

async function bootBundle(code) {
  var patched = code.indexOf(SPIDER_PATTERN) >= 0 ? code.split(SPIDER_PATTERN).join(SPIDER_PATCH) : code;
  STATE.patched = code.indexOf(SPIDER_PATTERN) >= 0;
  var shim = globalThis.__okboxCreateShim(host, __OKBOX_BUFFER.Buffer);
  shim.install(globalThis);
  (0, eval)(patched);
  var tWait = Date.now();
  var sites = await waitSpiders(12000);
  if (sites.length === 0) {
    sites = await waitSpiders(10000);
  }
  STATE.sites = sites;
  STATE.booted = sites.length > 0;
  /* 订阅 bundle 是完整 fastify 应用：注入补丁把服务器实例留在 __okboxServer 上，
     配置中心 H5（/website）和全部 REST API 都由它进程内提供 */
  STATE.server = globalThis.__okboxServer || null;
  host.log('cat-host: 注入 ' + (STATE.patched ? '命中' : '未命中') + '，站点 ' + sites.length + ' 个，订阅 ' + STATE.bundleBytes + ' 字节 等待 ' + (Date.now() - tWait) + 'ms');
  if (sites.length > 0) {
    writeSites(sites);
    /* 网盘登录由订阅自带「配置中心」（源菜单）管理，插件不收集、不回写 */
  }
  return sites;
}

/* 网盘凭据不做插件侧适配：订阅 bundle 自带配置中心（credentials/config 落盘 wexfnwconfig.json），
   用户在源菜单「配置中心」里填写，插件只负责把站点跑起来。订阅里没有的网盘自然也不会出现。 */

async function ensureBooted() {
  readSettings();
  if (STATE.booted && STATE.sites.length > 0) return STATE.sites;
  var code = fetchBundle();
  var sites = await bootBundle(code);
  if (sites.length === 0) throw new Error('订阅没有返回任何站点（注入' + (STATE.patched ? '命中' : '未命中') + ' fetch=' + JSON.stringify(globalThis.__okboxFetchStat || null) + '）');
  return sites;
}

/* ---------- 工具 ---------- */
function siteKey(site) { return String((site.meta && site.meta.key) || ''); }
function siteName(site) { return String((site.meta && site.meta.name) || siteKey(site)); }

async function allSites() { return await ensureBooted(); }

function findIn(list, key) {
  for (var i = 0; i < list.length; i++) if (siteKey(list[i]) === key) return list[i];
  return null;
}

/* 站点源：只出这一个站点的内容（源菜单里点哪个站点就只跑哪个） */
async function siteHome(key, all) {
  var site = findIn(all, key);
  if (!site) return { list: [], categories: [], error: '没有这个站点：' + key };
  var items = [];
  var cats = [];
  try {
    if (typeof site.home === 'function') {
      var r = await site.home(false);
      items = (r && r.list) || [];
      var cls = (r && r.class) || [];
      for (var i = 0; i < cls.length; i++) {
        var cid = String(cls[i].type_id || cls[i].type || '');
        if (cid.length > 0) cats.push({ id: cid, name: String(cls[i].type_name || cid) });
      }
      if (items.length === 0 && cats.length > 0 && typeof site.category === 'function') {
        var r2 = await site.category({ body: { id: cats[0].id, page: 1, extend: {} }, id: cats[0].id, page: 1 });
        items = (r2 && r2.list) || [];
      }
    } else if (typeof site.category === 'function') {
      var r3 = await site.category({ body: { id: '', page: 1, extend: {} }, id: '', page: 1 });
      items = (r3 && r3.list) || [];
    }
  } catch (err) {
    return { list: [], categories: [], error: String(err && err.message || err) };
  }
  var list = [];
  for (var j = 0; j < items.length; j++) list.push(toVod(site, items[j]));
  host.log('cat-host: 站点源 ' + key + ' 出 ' + list.length + ' 条');
  return { list: list, categories: cats };
}

async function pickSites(wantAll) {
  var all = await allSites();
  var wanted = setting('searchSites', '').trim();
  if (wanted.length > 0) {
    var keys = wanted.split(/[,，\s]+/);
    var picked = [];
    for (var i = 0; i < all.length; i++) if (keys.indexOf(siteKey(all[i])) >= 0) picked.push(all[i]);
    if (picked.length > 0) return picked;
  }
  /* 全站搜索：所有站点都参加，交给并发池控制节奏 */
  if (wantAll) return all.slice(0);
  var limit = parseInt(setting('maxSites', '4'), 10);
  if (isNaN(limit) || limit <= 0) limit = 4;
  if (limit > all.length) limit = all.length;
  /* 网盘站点优先：夸克/UC 凭据在这里才真正生效 */
  var pan = [];
  var rest = [];
  for (var j = 0; j < all.length; j++) {
    if (PAN_KEYS.indexOf(siteKey(all[j])) >= 0) pan.push(all[j]); else rest.push(all[j]);
  }
  var out = pan.slice(0, 2);
  for (var k = 0; k < rest.length && out.length < limit; k++) out.push(rest[k]);
  if (out.length === 0) out = all.slice(0, limit);
  return out;
}

function toVod(site, item) {
  return {
    name: String(item.vod_name || '未命名'),
    id: siteKey(site) + '|' + String(item.vod_id),
    remarks: siteName(site) + (item.vod_remarks ? ' · ' + item.vod_remarks : ''),
    poster: String(item.vod_pic || '')
  };
}

/* ---------- 入口 ---------- */
async function init() {
  readSettings();
  var info = { ok: true, keys: filledKeys().length };
  try {
    ensureBooted();
    info.sites = STATE.sites.length;
    info.bytes = STATE.bundleBytes;
    info.cached = STATE.fromCache;
    info.md5 = STATE.bundleMd5.slice(0, 8);
    info.sub = STATE.subIndex + 1;
    info.auth = STATE.authUsed ? 'basic' : 'none';
  } catch (err) {
    STATE.error = String(err && err.message || err);
    info.ok = false;
    info.error = STATE.error;
  }
  return info;
}

async function home(args) {
  globalThis.__okboxSealed = 0;
  globalThis.__okboxAbortToken = (globalThis.__okboxAbortToken || 0) + 1;
  var want = String((args && args.site) || '');
  var all = await allSites();
  if (want.length > 0) return await siteHome(want, all);
  var limit = parseInt(setting('homeSites', '4'), 10);
  if (isNaN(limit) || limit <= 0) limit = 4;
  if (limit > all.length) limit = all.length;
  var sites = all.slice(0, limit);
  var list = [];
  var failed = [];
  host.log('cat-host: 站点 keys ' + all.slice(0, 14).map(siteKey).join(','));
  /* 先铺自己的网盘（夸克/UC）：这里有 credentials 才能拿到的内容 */
  try {
    var mypan = null;
    for (var p = 0; p < all.length; p++) if (siteKey(all[p]) === 'mypan') { mypan = all[p]; break; }
    host.log('cat-host: mypan 存在 ' + (mypan ? '是' : '否'));
    if (mypan && typeof mypan.home === 'function' && typeof mypan.category === 'function') {
      var ph = await mypan.home();
      var cls = (ph && ph.class) || [];
      host.log('cat-host: mypan 分类 ' + cls.length + ' 个');
      var pick = null;
      for (var c1 = 0; c1 < cls.length; c1++) {
        if (/夸克|uc/i.test(String(cls[c1].type_name || ''))) { pick = cls[c1]; break; }
      }
      if (!pick && cls.length > 0) pick = cls[0];
      if (pick) {
        var pid = String(pick.type_id || pick.type || '');
        var pr = await mypan.category({ body: { id: pid, page: 1, extend: {} }, id: pid, page: 1, extend: {} });
        var pitems = (pr && pr.list) || [];
        for (var c2 = 0; c2 < pitems.length; c2++) list.push(toVod(mypan, pitems[c2]));
        host.log('cat-host: 网盘首页 ' + String(pick.type_name || '') + ' 条目 ' + pitems.length);
      }
    }
  } catch (err) {
    host.log('cat-host: 网盘首页失败 ' + String(err && err.message || err));
  }
  var started = Date.now();
  for (var i = 0; i < sites.length; i++) {
    if (Date.now() - started > 22000) break;
    var site = sites[i];
    try {
      var items = [];
      if (typeof site.home === 'function') {
        var reply = await site.home(true);
        items = (reply && reply.list) || [];
        if (items.length === 0 && reply && reply.class && reply.class.length > 0 && typeof site.category === 'function') {
          var tid = String(reply.class[0].type || reply.class[0].tid || '');
          var r2 = await site.category({ body: { id: tid, page: 1, extend: {} }, id: tid, page: 1 });
          items = (r2 && r2.list) || [];
        }
      }
      for (var j = 0; j < items.length; j++) list.push(toVod(site, items[j]));
      if (items.length === 0) failed.push(siteKey(site));
    } catch (err) {
      failed.push(siteKey(site));
    }
    if (list.length >= 40) break;
  }
  if (list.length === 0) {
    var cards = [];
    for (var k = 0; k < all.length; k++) cards.push({ name: siteName(all[k]), id: 'site|' + siteKey(all[k]), remarks: '猫爪站点', poster: '' });
    return { list: cards, error: '站点没有返回推荐内容：' + failed.slice(0, 5).join(',') };
  }
  return { list: list.slice(0, 60) };
}

async function category(args) {
  globalThis.__okboxSealed = 0;
  globalThis.__okboxAbortToken = (globalThis.__okboxAbortToken || 0) + 1;
  var a = args || {};
  var want = String(a.site || '');
  if (want.length === 0) return await home({});
  var all = await allSites();
  var site = findIn(all, want);
  if (!site) return { list: [], error: '没有这个站点：' + want };
  if (typeof site.category !== 'function') return { list: [] };
  var tid = String(a.id || '');
  if (tid === 'all') tid = '';
  var page = parseInt(String(a.page || '1'), 10);
  if (isNaN(page) || page <= 0) page = 1;
  try {
    var r = await site.category({ body: { id: tid, page: page, extend: {} }, id: tid, page: page });
    var items = (r && r.list) || [];
    var list = [];
    for (var i = 0; i < items.length; i++) list.push(toVod(site, items[i]));
    return { list: list, page: page };
  } catch (err) {
    return { list: [], error: String(err && err.message || err) };
  }
}

async function search(args) {
  /* 新调用开头重置上一轮的收尾封印：不重置的话 hostFetchAsync/fetch 全部被拒，
     第二次全站搜索就会所有站点失败、返回 0 结果 */
  globalThis.__okboxSealed = 0;
  globalThis.__okboxAbortToken = (globalThis.__okboxAbortToken || 0) + 1;
  var keyword = String((args && (args.keyword || args.wd)) || '').trim();
  var page = parseInt(String((args && args.page) || '1'), 10);
  if (isNaN(page) || page <= 0) page = 1;
  if (keyword.length === 0) return { list: [] };
  var sites;
  var want = String((args && args.site) || '');
  if (want.length > 0) {
    /* 站点源：只搜这一个站点 */
    try {
      var allOne = await allSites();
      var one = findIn(allOne, want);
      if (!one) return { list: [], error: '没有这个站点：' + want };
      sites = [one];
    } catch (err0) {
      return { list: [], error: String(err0 && err0.message || err0) };
    }
  } else {
    try { sites = await pickSites(args && args.all === true); } catch (err) { return { list: [], error: String(err && err.message || err) }; }
  }
  var list = [];
  var failed = [];
  var skipped = [];
  var started = Date.now();
  /* 并发池：宿主异步 HTTP 之后，多个站点的请求可以同时在飞 */
  var concurrency = parseInt(setting('searchConcurrency', '32'), 10);
  if (isNaN(concurrency) || concurrency <= 0) concurrency = 16;
  if (concurrency > sites.length) concurrency = sites.length;
  var perSite = parseInt(setting('searchSiteTimeoutMs', '4000'), 10);
  if (isNaN(perSite) || perSite <= 0) perSite = 6000;
  var budget = parseInt(setting('searchBudgetMs', '40000'), 10);
  if (isNaN(budget) || budget <= 0) budget = 40000;

  /* 单站超时：慢站不再拖住整轮，到点就当作失败跳过 */
  function withTimeout(promise, ms) {
    return new Promise(function (resolve, reject) {
      var done = false;
      var timer = setTimeout(function () {
        if (done) return;
        done = true;
        reject(new Error('site timeout'));
      }, ms);
      promise.then(function (value) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(value);
      }, function (err) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  var cursor = 0;
  /* 引擎的 setTimeout 不会按点触发，把单站超时下发给宿主网络层，
     这样慢站 8 秒就被切断，而不是等它自己慢慢返回 */
  var prevHttpTimeout = globalThis.__okboxHttpTimeoutMs;
  globalThis.__okboxHttpTimeoutMs = perSite;
  async function worker() {
    for (;;) {
      var i = cursor++;
      if (i >= sites.length) return;
      var site = sites[i];
      /* 预算硬截断：剩余时间不足时不再发起新站点，避免长尾把整轮拖住 */
      var left = budget - (Date.now() - started);
      if (left <= 0) {
        skipped.push(siteKey(site));
        continue;
      }
      try {
        var reply = await withTimeout(site.search({ body: { wd: keyword, pg: page }, wd: keyword, pg: page, page: page }), Math.min(perSite, left));
        var items = (reply && reply.list) || [];
        for (var j = 0; j < items.length; j++) list.push(toVod(site, items[j]));
      } catch (err2) {
        failed.push(siteKey(site));
      }
    }
  }
  var workers = [];
  for (var w = 0; w < concurrency; w++) workers.push(worker());
  await Promise.all(workers);
  if (prevHttpTimeout === undefined) { try { delete globalThis.__okboxHttpTimeoutMs; } catch (e) {} }
  else { globalThis.__okboxHttpTimeoutMs = prevHttpTimeout; }
  host.log('cat-host: 搜索 ' + keyword + ' 站点 ' + sites.length + ' 并发 ' + concurrency + ' 耗时 ' + (Date.now() - started) + 'ms 结果 ' + list.length + ' 失败 ' + failed.length + ' 跳过 ' + skipped.length);
  /* 收尾令牌：让仍在轮询的站点请求立刻放弃。
     引擎会把一次调用里的异步链在同一段脚本里抽干，遗留轮询会把调用拖长几十秒 */
  globalThis.__okboxAbortToken = (globalThis.__okboxAbortToken || 0) + 1;
  /* 封口：本轮搜索不再接受任何新请求，避免遗留任务继续续命（下一次调用开头会重置） */
  globalThis.__okboxSealed = 1;
  /* 丢掉残留定时器：否则引擎/泵会为了一个没人等的超时定时器自旋到它到期 */
  try { if (globalThis.__okboxDropTimers) globalThis.__okboxDropTimers(); } catch (eDrop) {}
  var notes = [];
  if (failed.length > 0) notes.push('失败:' + failed.slice(0, 6).join(','));
  if (skipped.length > 0) notes.push('超时跳过:' + skipped.slice(0, 6).join(','));
  // 注意：失败站点只是备注，不能放进 error —— App 把 error 当整批失败处理，会丢掉已经搜到的结果
  return { list: list, notes: notes.length > 0 ? notes.join('；') : undefined };
}

async function findSite(key) {
  var sites = await allSites();
  for (var i = 0; i < sites.length; i++) if (siteKey(sites[i]) === key) return sites[i];
  return null;
}

async function detail(args) {
  globalThis.__okboxSealed = 0;
  globalThis.__okboxAbortToken = (globalThis.__okboxAbortToken || 0) + 1;
  var raw = String((args && args.id) || '');
  var cut = raw.indexOf('|');
  if (cut < 0) return { item: null, groups: [], error: '缺少站点信息' };
  var key = raw.slice(0, cut);
  var vodId = raw.slice(cut + 1);
  var site = await findSite(key);
  if (!site) return { item: null, groups: [], error: '没有这个站点：' + key };
  try {
    var reply = await site.detail({ body: { id: [vodId] }, id: [vodId] });
    var first = ((reply && reply.list && reply.list[0]) || {});
    var groups = [];
    var froms = String(first.vod_play_from || '').split('$$$');
    var urls = String(first.vod_play_url || '').split('$$$');
    for (var i = 0; i < froms.length; i++) {
      if (!urls[i]) continue;
      var episodes = [];
      var parts = urls[i].split('#');
      for (var j = 0; j < parts.length; j++) {
        var seg = parts[j];
        var sp = seg.indexOf('$');
        var epName = sp >= 0 ? seg.slice(0, sp) : '第 ' + (j + 1) + ' 集';
        var epUrl = sp >= 0 ? seg.slice(sp + 1) : seg;
        episodes.push({ name: epName, url: key + '@@@' + vodId + '@@@' + encodeURIComponent(String(froms[i])) + '@@@' + String(j) + '@@@' + epUrl });
      }
      groups.push({ flag: froms[i], name: froms[i], episodes: episodes });
    }
    return {
      item: {
        name: String(first.vod_name || ''),
        id: raw,
        remarks: String(first.vod_year || ''),
        poster: String(first.vod_pic || ''),
        content: String(first.vod_content || first.vod_blurb || '')
      },
      groups: groups
    };
  } catch (err) {
    return { item: null, groups: [], error: String(err && err.message || err) };
  }
}

/* 猫爪网盘播放返回的是 127.0.0.1/proxy/…?pst=… 的内部代理地址，
   pst 里是 base64 的真实直链与请求头，这里解出来直接交给播放器 */
function unwrapPanUrl(url, headers) {
  var h = {};
  for (var k in headers) h[k] = headers[k];
  var m = /[?&]pst=([^&]+)/.exec(url);
  if (!m) return { url: url, headers: h };
  try {
    var raw = decodeURIComponent(m[1]).replace(/-/g, '+').replace(/_/g, '/');
    while (raw.length % 4 !== 0) raw += '=';
    var txt = Buffer.from(raw, 'base64').toString('utf8');
    var obj = JSON.parse(txt);
    if (obj.header) for (var p in obj.header) h[p] = obj.header[p];
    if (typeof obj.url === 'string' && obj.url.length > 0) return { url: obj.url, headers: h };
  } catch (e) {}
  return { url: url, headers: h };
}

/* ---------- 直链预检 ----------
 * 站点解析器有时会返回防盗链 HTML 页或已失效的跳转地址，播放器拉流时表现为「取流中断」，
 * App 只能等超时才切下一线路。这里在返回给 App 之前先拉一次内容校验：
 * - m3u8 类地址必须以 #EXTM3U 开头；带媒体后缀的（mp4/ts 等）不校验直接放行
 * - 判定结果缓存 60 秒，重复线路（同一个 URL）第二次直接秒失败，省一次超时
 */
var STREAM_VERDICT_TTL = 60000;

function streamVerdictKey(url, headers) {
  var ua = '';
  try { ua = String((headers && headers['User-Agent']) || (headers && headers['user-agent']) || ''); } catch (eH) {}
  return url + '|' + ua;
}

function cachedStreamVerdict(key) {
  try {
    var cache = globalThis.__okboxStreamVerdicts;
    if (!cache) return undefined;
    var hit = cache[key];
    if (!hit || (Date.now() - hit.ts) > STREAM_VERDICT_TTL) return undefined;
    return hit.ok;
  } catch (eC) { return undefined; }
}

function cacheStreamVerdict(key, ok) {
  try {
    if (!globalThis.__okboxStreamVerdicts) globalThis.__okboxStreamVerdicts = {};
    globalThis.__okboxStreamVerdicts[key] = { ok: ok, ts: Date.now() };
  } catch (eS) {}
}

async function validateStreamReply(reply) {
  var url = String((reply && reply.url) || '');
  var headers = (reply && reply.headers) || {};
  if (!/^https?:\/\//i.test(url)) return reply;
  /* 纯媒体直链没有「列表」可读，交给播放器自己处理 */
  if (/\.(mp4|mkv|flv|ts|mp3|m4a|mpd|mp3)(\?|$)/i.test(url)) return reply;
  var key = streamVerdictKey(url, headers);
  var cached = cachedStreamVerdict(key);
  if (cached === true) return reply;
  if (cached === false) return { url: '', error: '直链预检失败（缓存）：该地址不是有效播放列表' };
  try {
    var res = await fetch(url, { headers: headers });
    var text = await res.text();
    var ok = text.indexOf('#EXTM3U') === 0 || text.indexOf('#EXT-X') === 0;
    cacheStreamVerdict(key, ok);
    if (ok) return reply;
    host.log('cat-host: 直链预检失败 ' + url.slice(0, 80) + ' 内容 ' + text.slice(0, 40).replace(/\s+/g, ' '));
    return { url: '', error: '直链已失效（返回的不是播放列表）' };
  } catch (eV) {
    /* 网络层失败不缓存：可能只是抖动，交给播放器重试 */
    return { url: '', error: '直链预检请求失败：' + String(eV && eV.message || eV) };
  }
}

async function play(args) {
  globalThis.__okboxSealed = 0;
  globalThis.__okboxAbortToken = (globalThis.__okboxAbortToken || 0) + 1;
  var raw = String((args && (args.id || args.url || args.playUrl)) || '');
  if (/^https?:\/\//i.test(raw)) return validateStreamReply(await unwrapPanUrl(raw, {}));
  var parts = raw.split('@@@');
  if (parts.length < 5) return { url: '', error: '播放地址格式不对' };
  var key = parts[0];
  var vodId = parts[1];
  var flag = '';
  try { flag = decodeURIComponent(parts[2]); } catch (e) { flag = parts[2]; }
  var epUrl = parts.slice(4).join('@@@');
  /* 有些站点在剧集里直接给的是 http 直链，不需要再走站点自己的解析器 */
  if (/^https?:\/\//i.test(epUrl) && /\.(m3u8|mp4|mkv|flv|ts|mp3|m4a)(\?|$)/i.test(epUrl)) {
    return validateStreamReply(await unwrapPanUrl(epUrl, {}));
  }
  var site = await findSite(key);
  if (!site) return { url: '', error: '没有这个站点：' + key };
  try {
    var reply = await site.play({ body: { id: epUrl, flag: flag, ep: epUrl }, id: epUrl, flag: flag, ep: epUrl });
    var url = String((reply && reply.url) || '');
    if (url.length === 0) return { url: '', error: '解析没拿到地址（可能是网盘资源，需要网盘登录）' };
    return validateStreamReply(await unwrapPanUrl(url, (reply && reply.header) || {}));
  } catch (err) {
    return { url: '', error: String(err && err.message || err) };
  }
}

/* ---------- 弹幕 ----------
 * 走订阅包里自带的 danmu_api（与 tvbox-list 同一份实现），不依赖 App 的弹幕 API 列表。
 * 链路：剧名 -> 搜索匹配番剧 -> 取剧集 -> 拉评论，精简成 {p,m} 后内联回传。
 */
var DANMAKU_CAP = 3000;

function danmuApiRef() {
  var server = globalThis.__okboxServer;
  return (server && server.danmuApi) ? server.danmuApi : null;
}

/* 从各种「剧名 + 集数 + 站点标签」里洗出真正能搜的剧名 */
function danmakuKeyword(title) {
  var t = String(title === undefined || title === null ? '' : title);
  t = t.replace(/【[^】]*】/g, ' ');
  t = t.replace(/\[[^\]]*\]/g, ' ');
  t = t.replace(/from\s*[A-Za-z0-9_]+/gi, ' ');
  t = t.replace(/[（(]\s*(19|20)\d{2}\s*[)）]/g, ' ');
  t = t.replace(/第\s*[0-9]{1,4}\s*[集话期回季]/g, ' ');
  t = t.replace(/[（(][^）)]{0,20}[)）]/g, ' ');
  t = t.replace(/(先导片|预告片|预告|花絮|特辑|正片|完整版|高清版|超清|蓝光|国语版?|粤语版?|普通话版?|中字版?|未删减版?)/g, ' ');
  t = t.replace(/[\/\\|·•:：,，;；\-—_]+/g, ' ');
  t = t.replace(/\s+/g, ' ');
  return t.trim();
}

function flattenDanmakuSearch(root) {
  var out = [];
  if (!root) return out;
  if (Object.prototype.toString.call(root) === '[object Array]') return root.slice();
  for (var key in root) {
    var group = root[key];
    var arr = (group && Object.prototype.toString.call(group.data) === '[object Array]') ? group.data
      : (Object.prototype.toString.call(group) === '[object Array]' ? group : []);
    for (var i = 0; i < arr.length; i++) out.push(arr[i]);
  }
  return out;
}

function danmakuAnimeName(anime) {
  return String((anime && (anime.Name || anime.name || anime.animeTitle)) || '');
}

function danmakuAnimeId(anime) {
  return String((anime && (anime.Key || anime.Id || anime.id || anime.animeId)) || '');
}

function danmakuScore(anime, keyword) {
  var name = danmakuKeyword(danmakuAnimeName(anime));
  if (name === keyword) return 100;
  if (name.indexOf(keyword) === 0) return 80;
  if (name.indexOf(keyword) >= 0) return 60;
  if (keyword.indexOf(name) >= 0 && name.length >= 2) return 40;
  return 10;
}

function danmakuEpisodeNumber(text) {
  var m = /第\s*([0-9]{1,4})\s*[集话期回]/.exec(String(text || ''));
  return m ? parseInt(m[1], 10) : -1;
}

/* 挑集：优先「第 N+1 集」，兜底「第 N 集」，再兜底按索引 */
function pickDanmakuEpisode(episodes, index) {
  if (!episodes || episodes.length === 0) return null;
  var wanted = index + 1;
  var i;
  for (i = 0; i < episodes.length; i++) if (danmakuEpisodeNumber(episodes[i].Name) === wanted) return episodes[i];
  if (index > 0) {
    for (i = 0; i < episodes.length; i++) if (danmakuEpisodeNumber(episodes[i].Name) === index) return episodes[i];
  }
  var at = index < 0 ? 0 : (index >= episodes.length ? episodes.length - 1 : index);
  return episodes[at];
}

/* 精简成 App 直接吃的 {p:"秒,模式,颜色", m:"文本"}，按时间排序并按上限均匀抽样 */
function compactDanmaku(body, cap) {
  var root = null;
  try { root = JSON.parse(body); } catch (e) { root = null; }
  var raw = [];
  if (root) {
    if (Object.prototype.toString.call(root) === '[object Array]') raw = root;
    else if (root.comments) raw = root.comments;
    else if (root.data) raw = root.data;
    else if (root.list) raw = root.list;
  } else {
    /* XML 兜底：<d p="...">文本</d> */
    var segs = String(body || '').split('<d ');
    for (var s = 1; s < segs.length; s++) {
      var seg = segs[s];
      var close = seg.indexOf('</d>');
      if (close < 0) continue;
      var head = seg.substring(0, close);
      var ps = head.indexOf('p="');
      if (ps < 0) continue;
      var pe = head.indexOf('"', ps + 3);
      if (pe < 0) continue;
      var ts = head.indexOf('>', pe);
      if (ts < 0) continue;
      raw.push({ p: head.substring(ps + 3, pe), m: head.substring(ts + 1) });
    }
  }

  var seen = {};
  var list = [];
  for (var i = 0; i < raw.length; i++) {
    var item = raw[i] || {};
    var text = String(item.m || item.text || item.content || '');
    if (text.trim().length === 0) continue;
    var p = String(item.p || '');
    var sec = 0;
    var mode = 1;
    var color = 16777215;
    if (p.length > 0) {
      var parts = p.split(',');
      var s0 = parseFloat(parts[0]);
      sec = isNaN(s0) ? 0 : s0;
      var m1 = parseInt(parts[1], 10);
      if (!isNaN(m1) && m1 >= 1 && m1 <= 5) mode = m1;
      var c2 = parseInt(parts[2], 10);
      if (!isNaN(c2) && c2 > 1000) color = c2 & 0xFFFFFF;
    } else {
      var t0 = parseFloat(item.time === undefined ? (item.t === undefined ? 0 : item.t) : item.time);
      sec = isNaN(t0) ? 0 : t0;
    }
    if (sec < 0) sec = 0;
    var pOut = sec.toFixed(2) + ',' + mode + ',' + color;
    var key = pOut + '|' + text;
    if (seen[key]) continue;
    seen[key] = 1;
    list.push({ s: sec, p: pOut, m: text });
  }
  list.sort(function (a, b) { return a.s - b.s; });

  var limit = cap > 0 ? cap : DANMAKU_CAP;
  var kept = list;
  if (list.length > limit) {
    /* 均匀抽样，保证整集都有弹幕，而不是只剩片头 */
    var step = list.length / limit;
    kept = [];
    for (var k = 0; k < limit; k++) kept.push(list[Math.floor(k * step)]);
  }

  var chunks = [];
  for (var j = 0; j < kept.length; j++) {
    chunks.push('{"p":"' + kept[j].p + '","m":' + JSON.stringify(kept[j].m) + '}');
  }
  return { inline: '{"comments":[' + chunks.join(',') + ']}', count: kept.length, total: list.length, raw: raw.length };
}

async function ensureDanmuApi() {
  await ensureBooted();
  var dm = danmuApiRef();
  if (!dm) throw new Error('订阅里没有内置弹幕库');
  return dm;
}

/* 弹幕搜索入口：返回可点的番剧候选 */
async function danmakuSearch(args) {
  var rawKeyword = String((args && (args.keyword || args.title || args.name)) || '').trim();
  if (rawKeyword.length === 0) return { ok: false, items: [], error: '缺少搜索关键词' };
  var keyword = danmakuKeyword(rawKeyword) || rawKeyword;
  try {
    var dm = await ensureDanmuApi();
    var searched = await dm.search(keyword);
    var flat = flattenDanmakuSearch(searched && searched.result ? searched.result : searched);
    var scored = [];
    for (var i = 0; i < flat.length; i++) {
      var id = danmakuAnimeId(flat[i]);
      if (id.length === 0) continue;
      scored.push({ id: id, score: danmakuScore(flat[i], keyword), anime: flat[i] });
    }
    scored.sort(function (a, b) { return b.score - a.score; });
    var items = [];
    for (var j = 0; j < scored.length && items.length < 40; j++) {
      var anime = scored[j].anime;
      var name = danmakuKeyword(danmakuAnimeName(anime));
      var source = String(anime.source || '');
      items.push({
        id: scored[j].id,
        title: name.length > 0 ? name : danmakuAnimeName(anime),
        source: source,
        subtitle: String(anime.TypeName || anime.typeName || '')
      });
    }
    host.log('cat-host: 弹幕搜索 ' + keyword + ' 命中 ' + items.length + ' 个');
    return { ok: true, keyword: keyword, items: items };
  } catch (err) {
    return { ok: false, items: [], keyword: keyword, error: String((err && err.message) || err) };
  }
}

/* 弹幕加载入口：剧名 + 集索引 -> 内联 JSON */
async function danmaku(args) {
  var rawTitle = String((args && (args.title || args.name || args.keyword)) || '').trim();
  var episodeIndex = parseInt((args && args.episodeIndex) || 0, 10);
  if (isNaN(episodeIndex) || episodeIndex < 0) episodeIndex = 0;
  var cap = parseInt((args && args.limit) || DANMAKU_CAP, 10);
  if (isNaN(cap) || cap <= 0) cap = DANMAKU_CAP;
  var presetId = String((args && (args.animeId || args.id)) || '');
  if (rawTitle.length === 0 && presetId.length === 0) return { ok: false, error: '缺少剧名' };

  var cacheKey = rawTitle + '#' + episodeIndex + '#' + cap + '#' + presetId;
  if (STATE.danmakuCache && STATE.danmakuCache[cacheKey]) {
    var hit = STATE.danmakuCache[cacheKey];
    hit.cached = true;
    return hit;
  }

  try {
    var dm = await ensureDanmuApi();
    var keyword = danmakuKeyword(rawTitle) || rawTitle;
    var animeId = presetId;
    var animeName = keyword;
    var animeSource = '';

    if (animeId.length === 0) {
      var searched = await dm.search(keyword);
      var flat = flattenDanmakuSearch(searched && searched.result ? searched.result : searched);
      if (flat.length === 0) return { ok: true, count: 0, total: 0, inline: '', title: keyword, reason: '没搜到这部剧' };
      var best = null;
      var bestScore = -1;
      for (var i = 0; i < flat.length; i++) {
        var sc = danmakuScore(flat[i], keyword);
        if (sc > bestScore) { bestScore = sc; best = flat[i]; }
      }
      if (!best) return { ok: true, count: 0, total: 0, inline: '', title: keyword, reason: '没匹配到剧集' };
      animeId = danmakuAnimeId(best);
      animeName = danmakuKeyword(danmakuAnimeName(best)) || keyword;
      animeSource = String(best.source || '');
    }

    var episodes = [];
    try { episodes = await dm.getEpisodes(animeName); } catch (e) { episodes = []; }
    if (!episodes || episodes.length === 0) {
      return { ok: true, count: 0, total: 0, inline: '', title: animeName, reason: '这部剧没有可用的剧集' };
    }
    var ep = pickDanmakuEpisode(episodes, episodeIndex);
    var epId = String((ep && (ep.Key || ep.Id)) || '');
    if (epId.length === 0) return { ok: true, count: 0, total: 0, inline: '', title: animeName, reason: '剧集没有 id' };

    var res = await dm.text('/api/v2/comment/' + encodeURIComponent(epId) + '?withRelated=true&chConvert=0');
    var body = String((res && res.text) || '');
    if (body.length === 0) return { ok: true, count: 0, total: 0, inline: '', title: animeName, reason: '弹幕库返回空' };

    var packed = compactDanmaku(body, cap);
    var out = {
      ok: true,
      count: packed.count,
      total: packed.total,
      inline: packed.inline,
      title: animeName,
      source: animeSource,
      episodeId: epId,
      episodeName: String((ep && ep.Name) || ''),
      episodeIndex: episodeIndex
    };
    if (!STATE.danmakuCache) STATE.danmakuCache = {};
    STATE.danmakuCache[cacheKey] = out;
    host.log('cat-host: 弹幕 ' + animeName + ' 第' + (episodeIndex + 1) + '集 ' + packed.count + '/' + packed.total + ' 条，' + packed.inline.length + ' 字节');
    return out;
  } catch (err) {
    return { ok: false, count: 0, total: 0, inline: '', title: keyword, error: String((err && err.message) || err) };
  }
}

/* 宿主预热时会调这个入口：boot 订阅并把站点清单写进 data/sources.json */
async function sources() {
  var all = await allSites();
  writeSites(all);
  var names = [];
  for (var i = 0; i < all.length && i < 3; i++) names.push(siteName(all[i]));
  return { ok: true, count: all.length, sample: names.join(',') };
}

globalThis.__plugin = {
  init: init,
  sources: sources,
  home: home,
  category: category,
  search: search,
  detail: detail,
  play: play,
  danmaku: danmaku,
  danmakuSearch: danmakuSearch,
  configCards: configCards,
  websiteRequest: websiteRequest,
  websiteRequestChunk: websiteRequestChunk,
  diagConfig: diagConfig
};

/* ---------- 配置中心（订阅自带 H5，经 fastify inject 进程内代理） ---------- */

/* 卡片展示顺序与中文名：providers 里的 key -> 卡片标题 */
var PROVIDER_ORDER = ['quark', 'uc', 'baidu', 'pan115', 'pan123', 'pan123ziyuan', 'pan189', 'new139', 'thunder', 'woniu4k', 'guangya', 'guangyazhenying', 'bili', 'emby'];
var PROVIDER_NAMES = {
  quark: '夸克网盘', uc: 'UC网盘', baidu: '百度网盘', pan115: '115网盘',
  pan123: '123云盘', pan123ziyuan: '123资源', pan189: '天翼云盘', new139: '移动云盘',
  thunder: '迅雷云盘', woniu4k: '蜗牛网盘', guangya: '光大雅阅', guangyazhenying: '光影神鹰',
  bili: '哔哩哔哩', emby: 'Emby'
};

function configServer() {
  var server = globalThis.__okboxServer;
  if (!server || typeof server.inject !== 'function' && typeof server.__okboxDispatch !== 'function') {
    throw new Error('配置中心服务未就绪：订阅注入未命中（fastify 服务器不可用）');
  }
  return server;
}

/* 进程内请求派发：优先 shim 的轻量 dispatch（伪造 req/res 直接进 fastify 路由），
   inject 在 JSVM 里依赖真实 node 流不可用，这里作为兜底保留 */
function serverRequest(server, method, url, headers, payload) {
  /* fastify app.server 才是 shim 的 fakeServer（__okboxDispatch 在它上面）；
     inject 在 JSVM 里依赖真实 node 流不可用，仅作兜底 */
  var raw = server && server.server && typeof server.server.__okboxDispatch === 'function' ? server.server : server;
  if (typeof raw.__okboxDispatch === 'function') {
    return raw.__okboxDispatch({ method: method, url: url, headers: headers, payload: payload });
  }
  return server.inject({ method: method, url: url, headers: headers, payload: payload });
}

/* 诊断：逐步试 fastify 路由，把失败堆栈带回宿主日志 */
async function diagConfig() {
  var server = configServer();
  var out = { hasInject: typeof server.inject === 'function', hasDispatch: typeof server.__okboxDispatch === 'function' };
  var probes = [
    { name: 'health', method: 'GET', url: '/health' },
    { name: 'check', method: 'GET', url: '/check' },
    { name: 'website', method: 'GET', url: '/website' },
    { name: 'status', method: 'GET', url: '/website/api/status' }
  ];
  out.probes = [];
  for (var i = 0; i < probes.length; i++) {
    var p = probes[i];
    try {
      var r = await serverRequest(server, p.method, p.url, {}, '');
      out.probes.push({ name: p.name, status: r.statusCode, len: (r.rawPayload || '').length });
    } catch (err) {
      out.probes.push({ name: p.name, error: String(err && err.message || err), stack: String(err && err.stack || '').slice(0, 600) });
    }
  }
  host.log('cat-host: diagConfig ' + JSON.stringify(out).slice(0, 1200));
  return out;
}

/* 卡片清单：登录状态来自订阅自己的 /website/api/status（login/configured/state/label） */
async function serverRequestRetry(server, method, url, headers, payload) {
  /* boot 刚完成的瞬间 fastify 路由可能尚未注册完（命中 404 链抛 TypeError），
     这里带间隔重试，等路由就绪 */
  var lastErr = null;
  for (var attempt = 0; attempt < 10; attempt++) {
    if (attempt > 0) await new Promise(function (r) { setTimeout(r, 300); });
    try {
      return await serverRequest(server, method, url, headers, payload);
    } catch (e) {
      lastErr = e;
      var msg = String(e && e.message || e);
      /* 404 链的路由竞态表现为 length TypeError；其余错误不重试直接抛 */
      if (msg.indexOf('length') < 0) throw e;
    }
  }
  throw lastErr;
}

async function configCards() {
  await allSites(); /* 冷启动先 boot 订阅，__okboxServer 是 boot 时注入的 */
  var server = configServer();
  var reply;
  try {
    reply = await serverRequestRetry(server, 'GET', '/website/api/status', {}, '');
  } catch (e) {
    /* 把堆栈直接透给 App 日志，方便真机定位（PC 复现不了的 JSVM 差异） */
    throw new Error('卡片请求异常: ' + String(e && e.stack ? e.stack : e).slice(0, 500));
  }
  if (reply.statusCode !== 200) throw new Error('配置中心状态接口 HTTP ' + reply.statusCode);
  var payload = {};
  try { payload = JSON.parse(reply.payload) || {}; } catch (e) { throw new Error('配置中心状态解析失败'); }
  var providers = (payload.data && payload.data.providers) || {};
  var cards = [];
  for (var i = 0; i < PROVIDER_ORDER.length; i++) {
    var key = PROVIDER_ORDER[i];
    var p = providers[key];
    if (!p) continue;
    cards.push({
      key: key,
      name: PROVIDER_NAMES[key] || key,
      login: p.login === true,
      configured: p.configured === true,
      state: String(p.state || ''),
      label: String(p.label || '')
    });
  }
  host.log('cat-host: 配置中心卡片 ' + cards.length + ' 个');
  return { ok: true, cards: cards, webUrl: 'http://127.0.0.1:9988/website' };
}

/* 本地 HTTP 转发入口：App 的 127.0.0.1:9988 服务器把 /website 请求原样转进来，
   用 fastify inject 在进程内跑完整个 H5 + REST API，再把响应交回给 WebView */
async function websiteRequest(args) {
  var a = args || {};
  await allSites(); /* 冷启动先 boot 订阅，__okboxServer 是 boot 时注入的 */
  var server = configServer();
  var method = String(a.method || 'GET').toUpperCase();
  var url = String(a.url || '/');
  if (url.charAt(0) !== '/') url = '/' + url;
  /* Connection/Content-Length 由派发层自己管；Accept-Encoding 压过，
     避免订阅返回 gzip 让转发层解不出文本。Host 保留：H5 用它拼绝对地址。 */
  var headers = {};
  var hs = a.headers || {};
  for (var k in hs) {
    var lk = String(k).toLowerCase();
    if (lk === 'connection' || lk === 'content-length' || lk === 'accept-encoding') continue;
    headers[k] = String(hs[k]);
  }
  var payload = '';
  if (a.bodyB64 && String(a.bodyB64).length > 0) {
    payload = __OKBOX_BUFFER.Buffer.from(String(a.bodyB64), 'base64');
  } else if (a.body && String(a.body).length > 0) {
    payload = String(a.body);
  }
  var reply;
  try {
    reply = await serverRequestRetry(server, method, url, headers, payload);
  } catch (e) {
    /* 堆栈直接透给 App 日志，真机定位 JSVM 差异 */
    throw new Error('转发请求异常: ' + String(e && e.stack ? e.stack : e).slice(0, 500));
  }
  var outHeaders = {};
  try {
    var rh = reply.headers || {};
    for (var hk in rh) outHeaders[hk] = String(rh[hk]);
  } catch (e) {}
  /* 真机引擎对超大返回串封送会挂死/截断（97KB b64 复现，小包正常）。
     响应体改成寄存 + 分块拉取：这里只返回小元数据和引用号。 */
  var bodyBuf = null;
  try { bodyBuf = __OKBOX_BUFFER.Buffer.from(reply.rawPayload || reply.payload || ''); } catch (e) {}
  var ref = '';
  if (bodyBuf && bodyBuf.length > 0) {
    ref = 'r' + Date.now().toString(36) + (STATE.respSeq = (STATE.respSeq || 0) + 1);
    STATE.respStore[ref] = bodyBuf;
    /* 只保留最近 8 个响应，防内存涨 */
    var refs = Object.keys(STATE.respStore);
    while (refs.length > 8) { delete STATE.respStore[refs.shift()]; refs = Object.keys(STATE.respStore); }
  }
  host.log('cat-host: website ' + method + ' ' + url + ' -> ' + reply.statusCode + ' ' + (bodyBuf ? bodyBuf.length : 0) + 'B ref=' + ref);
  return { status: reply.statusCode, headers: outHeaders, bodyRef: ref, bodyLen: bodyBuf ? bodyBuf.length : 0 };
}

/* 分块拉取响应体：App 按 offset/size 取 base64 切片，绕开大结果封送 */
async function websiteRequestChunk(args) {
  var a = args || {};
  var ref = String(a.ref || '');
  var buf = STATE.respStore ? STATE.respStore[ref] : null;
  if (!buf) return { ok: false, error: '响应体不存在或已过期 ref=' + ref };
  var offset = Number(a.offset) || 0;
  var size = Number(a.size) || 8192;
  if (offset < 0) offset = 0;
  if (offset >= buf.length) return { ok: true, b64: '', done: true };
  var slice = buf.slice(offset, Math.min(offset + size, buf.length));
  return { ok: true, b64: slice.toString('base64'), done: offset + slice.length >= buf.length };
}
