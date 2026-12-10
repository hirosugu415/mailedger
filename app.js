/* mailedger - GitHub Pages 側（バックエンドなし） */
(function () {
  'use strict';

  var CFG = window.MAILEDGER_CONFIG;
  var P = window.MailedgerParser;
  var C = P.COL;
  var SCOPES = 'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/drive.file';
  var TOKEN_KEY = 'mailedger.token';
  var SHEET_KEY = 'mailedger.spreadsheetId';
  var MONTH_KEY = 'mailedger.month';
  var LOCK_TTL_MS = 3 * 60 * 1000;
  var CHUNK = 100;       // 1回のロックで追記する件数（Sheets のリクエスト数を抑える）
  var CONCURRENCY = 5;   // Gmail 本文取得の並列数

  var $ = function (id) { return document.getElementById(id); };
  var state = { token: null, sheetId: null, rows: [], rules: [], month: null, busy: false };
  var tokenClient = null;
  var pendingLogin = null;

  // ---------------- 認証（Google Identity Services トークンフロー） ----------------

  function loadToken() {
    try {
      var t = JSON.parse(localStorage.getItem(TOKEN_KEY));
      if (t && t.expiresAt > Date.now() + 60 * 1000) return t.accessToken;
    } catch (e) { /* ignore */ }
    return null;
  }

  function saveToken(accessToken, expiresIn) {
    localStorage.setItem(TOKEN_KEY, JSON.stringify({ accessToken: accessToken, expiresAt: Date.now() + expiresIn * 1000 }));
  }

  function initTokenClient() {
    if (tokenClient || !window.google || !google.accounts) return !!tokenClient;
    tokenClient = google.accounts.oauth2.initTokenClient({
      client_id: CFG.clientId,
      scope: SCOPES,
      callback: function (resp) {
        var p = pendingLogin; pendingLogin = null;
        if (resp.error) { if (p) p.reject(new Error(resp.error_description || resp.error)); return; }
        if (!google.accounts.oauth2.hasGrantedAllScopes(resp, 'https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/drive.file')) {
          if (p) p.reject(new Error('Gmail とドライブの両方の権限を許可してください'));
          return;
        }
        saveToken(resp.access_token, Number(resp.expires_in) || 3600);
        state.token = resp.access_token;
        if (p) p.resolve();
      },
      error_callback: function (err) {
        var p = pendingLogin; pendingLogin = null;
        if (p) p.reject(new Error(err && err.type === 'popup_closed' ? 'ログインがキャンセルされました' : 'ログインに失敗しました'));
      }
    });
    return true;
  }

  /** ボタン操作から呼ぶこと（ポップアップのため） */
  function login() {
    if (!initTokenClient()) return Promise.reject(new Error('Google のスクリプトを読み込み中です。少し待ってからもう一度押してください'));
    return new Promise(function (resolve, reject) {
      pendingLogin = { resolve: resolve, reject: reject };
      tokenClient.requestAccessToken({ prompt: '' });
    });
  }

  function logout() {
    if (state.token && window.google) google.accounts.oauth2.revoke(state.token, function () {});
    localStorage.removeItem(TOKEN_KEY);
    state.token = null;
    location.reload();
  }

  // ---------------- API ヘルパ ----------------

  function AuthError(msg) { this.message = msg; this.name = 'AuthError'; }
  AuthError.prototype = Object.create(Error.prototype);

  // API ごとの送信間隔（ミリ秒）。Gmail は 1 分あたり 15,000 ユニット（get 1 回 = 5）、
  // Sheets は 1 分あたり 60 リクエスト/ユーザーが上限なので、余裕を持って間隔を空ける
  var THROTTLE = { gmail: { gap: 100, next: 0 }, sheets: { gap: 1100, next: 0 }, other: { gap: 0, next: 0 } };

  async function throttle(url) {
    var t = url.indexOf('gmail.googleapis.com') >= 0 ? THROTTLE.gmail
      : url.indexOf('sheets.googleapis.com') >= 0 ? THROTTLE.sheets : THROTTLE.other;
    var now = Date.now();
    var at = Math.max(now, t.next);
    t.next = at + t.gap;
    if (at > now) await sleep(at - now);
  }

  function isQuotaError(status, text) {
    return status === 429 || (status === 403 && /quota|rateLimitExceeded|userRateLimitExceeded/i.test(text));
  }

  async function api(url, opts, retry) {
    opts = opts || {};
    retry = retry || 0;
    if (!state.token) throw new AuthError('ログインが必要です');
    await throttle(url);
    var headers = { Authorization: 'Bearer ' + state.token };
    if (opts.body) headers['Content-Type'] = 'application/json';
    var res = await fetch(url, { method: opts.method || 'GET', headers: headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
    if (res.status === 401) {
      localStorage.removeItem(TOKEN_KEY);
      state.token = null;
      updateAuthUi();
      throw new AuthError('ログインの有効期限が切れました。もう一度ログインしてください');
    }
    if (res.ok) return res.status === 204 ? null : res.json();

    var text = await res.text();
    if (isQuotaError(res.status, text) && retry < 6) {
      // 分単位の上限なので、1 分枠がリセットされるまで待つ
      var wait = Math.min(60, 15 * (retry + 1));
      status('API の利用上限に達したため ' + wait + ' 秒待っています…（自動で再開します）');
      await sleep(wait * 1000);
      return api(url, opts, retry + 1);
    }
    if (res.status >= 500 && retry < 4) {
      await sleep(1000 * Math.pow(2, retry));
      return api(url, opts, retry + 1);
    }
    throw new Error('API エラー ' + res.status + ': ' + text.slice(0, 300));
  }

  var SHEETS = 'https://sheets.googleapis.com/v4/spreadsheets/';
  var GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me/';

  function sheetsUrl(path, params) {
    var q = params ? '?' + new URLSearchParams(params).toString() : '';
    return SHEETS + state.sheetId + path + q;
  }

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  // ---------------- スプレッドシート ----------------

  /** このアプリが作ったスプシを探す（drive.file スコープで見えるのはアプリ作成ファイルのみ）。なければ作る */
  async function ensureSpreadsheet() {
    var saved = localStorage.getItem(SHEET_KEY);
    if (saved) { state.sheetId = saved; return; }
    var q = "appProperties has { key='mailedger' and value='ledger' } and trashed=false";
    var found = await api('https://www.googleapis.com/drive/v3/files?' + new URLSearchParams({ q: q, fields: 'files(id,name)', orderBy: 'createdTime' }));
    if (found.files && found.files.length) {
      state.sheetId = found.files[0].id;
    } else {
      status('スプレッドシートを作成しています…');
      var file = await api('https://www.googleapis.com/drive/v3/files', {
        method: 'POST',
        body: { name: CFG.spreadsheetName, mimeType: 'application/vnd.google-apps.spreadsheet', appProperties: { mailedger: 'ledger' } }
      });
      state.sheetId = file.id;
      await initSheets();
    }
    localStorage.setItem(SHEET_KEY, state.sheetId);
  }

  async function initSheets() {
    var meta = await api(sheetsUrl('', { fields: 'sheets.properties' }));
    var first = meta.sheets[0].properties.sheetId;
    await api(sheetsUrl(':batchUpdate'), {
      method: 'POST',
      body: { requests: [
        { updateSheetProperties: { properties: { sheetId: first, title: 'transactions', gridProperties: { frozenRowCount: 1 } }, fields: 'title,gridProperties.frozenRowCount' } },
        { addSheet: { properties: { title: 'categories', gridProperties: { frozenRowCount: 1 } } } },
        { addSheet: { properties: { title: 'meta' } } }
      ] }
    });
    await api(sheetsUrl('/values:batchUpdate'), {
      method: 'POST',
      body: { valueInputOption: 'RAW', data: [
        { range: 'transactions!A1', values: [P.HEADER] },
        { range: 'categories!A1', values: [['キーワード', 'カテゴリ']].concat(P.DEFAULT_CATEGORIES) },
        { range: 'meta!A1', values: [['lock']] }
      ] }
    });
  }

  async function loadData() {
    var res = await api(sheetsUrl('/values:batchGet', { ranges: 'transactions!A2:I', valueRenderOption: 'UNFORMATTED_VALUE' })
      + '&ranges=' + encodeURIComponent('categories!A2:B'));
    state.rows = (res.valueRanges[0].values || []).map(normalizeRow).filter(function (r) { return r[C.messageId]; });
    state.rules = (res.valueRanges[1].values || []).filter(function (r) { return r[0]; });
  }

  function normalizeRow(r) {
    var row = [];
    for (var i = 0; i < P.HEADER.length; i++) row.push(r[i] === undefined ? '' : r[i]);
    if (row[C.amount] !== '' && typeof row[C.amount] !== 'number') {
      var n = Number(row[C.amount]);
      row[C.amount] = isNaN(n) ? '' : n;
    }
    return row;
  }

  async function readIdColumn() {
    var res = await api(sheetsUrl('/values/' + encodeURIComponent('transactions!A2:A')));
    return (res.values || []).map(function (r) { return r[0]; });
  }

  // GAS と共用のロック（meta!B1 = 所有者, C1 = 期限）
  async function acquireLock(token) {
    for (var attempt = 0; attempt < 20; attempt++) {
      var res = await api(sheetsUrl('/values/' + encodeURIComponent('meta!B1:C1'), { valueRenderOption: 'UNFORMATTED_VALUE' }));
      var v = (res.values && res.values[0]) || [];
      if (!v[0] || (Number(v[1]) || 0) < Date.now()) {
        await api(sheetsUrl('/values/' + encodeURIComponent('meta!B1:C1'), { valueInputOption: 'RAW' }), {
          method: 'PUT', body: { values: [[token, Date.now() + LOCK_TTL_MS]] }
        });
        await sleep(1500);
        var check = await api(sheetsUrl('/values/' + encodeURIComponent('meta!B1')));
        if (check.values && check.values[0] && check.values[0][0] === token) return;
      } else {
        status('GAS が取り込み中のため待っています…');
      }
      await sleep(3000);
    }
    throw new Error('ロックを取得できませんでした。しばらくしてからもう一度試してください');
  }

  async function releaseLock(token) {
    var res = await api(sheetsUrl('/values/' + encodeURIComponent('meta!B1')));
    if (res.values && res.values[0] && res.values[0][0] === token) {
      await api(sheetsUrl('/values/' + encodeURIComponent('meta!B1:C1') + ':clear'), { method: 'POST', body: {} });
    }
  }

  // ---------------- Gmail 取り込み ----------------

  function b64urlToBytes(data) {
    var bin = atob(data.replace(/-/g, '+').replace(/_/g, '/'));
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  function decodeBody(part) {
    var bytes = b64urlToBytes(part.body.data);
    var ct = header(part.headers, 'Content-Type') || '';
    var cm = ct.match(/charset="?([^";\s]+)/i);
    var charset = cm ? cm[1].toLowerCase() : 'utf-8';
    if (bytes.indexOf(0x1b) >= 0 && /2022/.test(charset)) return new TextDecoder('iso-2022-jp').decode(bytes);
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch (e) {
      try { return new TextDecoder(charset).decode(bytes); } catch (e2) { return new TextDecoder('utf-8').decode(bytes); }
    }
  }

  function header(headers, name) {
    var h = (headers || []).find(function (x) { return x.name.toLowerCase() === name.toLowerCase(); });
    return h ? h.value : '';
  }

  /** GAS の getBody() と揃えるため HTML パートを優先 */
  function extractBody(payload) {
    var html = null, plain = null;
    (function walk(p) {
      if (p.mimeType === 'text/html' && p.body && p.body.data && html === null) html = decodeBody(p);
      else if (p.mimeType === 'text/plain' && p.body && p.body.data && plain === null) plain = decodeBody(p);
      (p.parts || []).forEach(walk);
    })(payload);
    return html !== null ? html : (plain || '');
  }

  async function fetchRow(id) {
    var msg = await api(GMAIL + 'messages/' + id + '?format=full');
    var subject = header(msg.payload.headers, 'Subject');
    return P.toRow(id, new Date(Number(msg.internalDate)), extractBody(msg.payload), subject, state.rules, 'web');
  }

  async function mapLimit(items, limit, fn) {
    var out = new Array(items.length), i = 0;
    async function worker() { while (i < items.length) { var k = i++; out[k] = await fn(items[k]); } }
    var ws = [];
    for (var w = 0; w < Math.min(limit, items.length); w++) ws.push(worker());
    await Promise.all(ws);
    return out;
  }

  /**
   * full=false: 新しい順に一覧し、既知だけのページが来たら止める（通常の取り込み）
   * full=true : 全件一覧して未取り込み分をすべて取得。中断しても再実行で続きから
   */
  async function runImport(full) {
    if (state.busy) return;
    state.busy = true;
    setBusy(true);
    var lockToken = 'web-' + Math.random().toString(36).slice(2);
    try {
      await loadData();
      var known = new Set(state.rows.map(function (r) { return r[C.messageId]; }));
      var ids = [], pageToken = '';
      do {
        var params = { q: CFG.query, maxResults: '500' };
        if (pageToken) params.pageToken = pageToken;
        var list = await api(GMAIL + 'messages?' + new URLSearchParams(params));
        var fresh = (list.messages || []).map(function (m) { return m.id; }).filter(function (id) { return !known.has(id); });
        ids = ids.concat(fresh);
        pageToken = list.nextPageToken;
        status('メールを検索中… ' + ids.length + ' 件の未取り込み');
        if (!full && fresh.length === 0) break;
      } while (pageToken);

      if (!ids.length) { status('新しいメールはありません'); return; }
      ids.reverse(); // 古い順に追記
      var added = 0;
      for (var s = 0; s < ids.length; s += CHUNK) {
        var chunk = ids.slice(s, s + CHUNK);
        status('取り込み中… ' + Math.min(s + CHUNK, ids.length) + ' / ' + ids.length);
        var rows = await mapLimit(chunk, CONCURRENCY, fetchRow);
        await acquireLock(lockToken);
        try {
          var current = new Set(await readIdColumn()); // ロック内で最新の ID を再確認
          rows = rows.filter(function (r) { return !current.has(r[C.messageId]); });
          if (rows.length) {
            await api(sheetsUrl('/values/' + encodeURIComponent('transactions!A1') + ':append', { valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS' }), {
              method: 'POST', body: { values: rows }
            });
            added += rows.length;
          }
        } finally {
          await releaseLock(lockToken);
        }
      }
      await loadData();
      render();
      status(added + ' 件取り込みました');
    } catch (e) {
      if (e instanceof AuthError) throw e; // withAuth が再ログインして再実行する
      handleError(e);
    } finally {
      state.busy = false;
      setBusy(false);
    }
  }

  // ---------------- カテゴリ ----------------

  /** messageId → 行番号（シート上の1始まり） */
  async function rowNumbers() {
    var ids = await readIdColumn();
    var map = new Map();
    ids.forEach(function (id, i) { if (id && !map.has(id)) map.set(id, i + 2); });
    return map;
  }

  async function writeCategories(updates) {
    if (!updates.length) return;
    var map = await rowNumbers();
    var data = updates.filter(function (u) { return map.has(u.id); }).map(function (u) {
      return { range: 'transactions!H' + map.get(u.id), values: [[u.category]] };
    });
    if (data.length) await api(sheetsUrl('/values:batchUpdate'), { method: 'POST', body: { valueInputOption: 'RAW', data: data } });
  }

  async function saveCategory(row, category, keyword) {
    var updates = [{ id: row[C.messageId], category: category }];
    if (keyword) {
      await api(sheetsUrl('/values/' + encodeURIComponent('categories!A1') + ':append', { valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS' }), {
        method: 'POST', body: { values: [[keyword, category]] }
      });
      state.rules.unshift([keyword, category]);
      state.rows.forEach(function (r) {
        if (r !== row && !r[C.category] && P.classify(r[C.merchant], [[keyword, category]])) updates.push({ id: r[C.messageId], category: category });
      });
    }
    await writeCategories(updates);
    var ids = new Set(updates.map(function (u) { return u.id; }));
    state.rows.forEach(function (r) { if (ids.has(r[C.messageId])) r[C.category] = category; });
    render();
    status(updates.length > 1 ? updates.length + ' 件のカテゴリを更新しました' : 'カテゴリを更新しました');
  }

  async function reclassify() {
    await loadData();
    var updates = [];
    state.rows.forEach(function (r) {
      if (r[C.category]) return;
      var c = P.classify(r[C.merchant], state.rules);
      if (c) updates.push({ id: r[C.messageId], category: c });
    });
    await writeCategories(updates);
    await loadData();
    render();
    status(updates.length + ' 件を再分類しました');
  }

  // ---------------- 画面 ----------------

  var yen = new Intl.NumberFormat('ja-JP', { style: 'currency', currency: 'JPY' });

  function monthOf(r) { return String(r[C.usedAt] || r[C.receivedAt] || '').slice(0, 7); }
  function isProblem(r) { return typeof r[C.amount] !== 'number' || !r[C.usedAt] || !r[C.merchant]; }

  function render() {
    var months = Array.from(new Set(state.rows.map(monthOf).filter(Boolean))).sort().reverse();
    var now = P.formatJst(new Date()).slice(0, 7);
    if (months.indexOf(now) < 0) months.unshift(now);
    if (!state.month || months.indexOf(state.month) < 0) state.month = localStorage.getItem(MONTH_KEY) || months[0];
    if (months.indexOf(state.month) < 0) state.month = months[0];

    var sel = $('month-select');
    sel.innerHTML = '';
    months.forEach(function (m) {
      var o = document.createElement('option');
      o.value = m; o.textContent = m.replace('-', '年') + '月';
      sel.appendChild(o);
    });
    sel.value = state.month;
    $('prev-month').disabled = months.indexOf(state.month) >= months.length - 1;
    $('next-month').disabled = months.indexOf(state.month) <= 0;

    var rows = state.rows.filter(function (r) { return monthOf(r) === state.month; })
      .sort(function (a, b) { return String(b[C.usedAt] || b[C.receivedAt]).localeCompare(String(a[C.usedAt] || a[C.receivedAt])); });

    var total = 0, unknown = 0;
    var byCat = new Map();
    rows.forEach(function (r) {
      if (typeof r[C.amount] !== 'number') { unknown++; return; }
      total += r[C.amount];
      var c = r[C.category] || '未分類';
      byCat.set(c, (byCat.get(c) || 0) + r[C.amount]);
    });
    $('total').textContent = yen.format(total);
    $('total-note').textContent = unknown ? '金額不明・外貨 ' + unknown + ' 件は合計に含まれていません' : '';

    var cats = Array.from(byCat.entries()).sort(function (a, b) { return b[1] - a[1]; });
    var max = cats.reduce(function (m, c) { return Math.max(m, c[1]); }, 0);
    var ul = $('by-category');
    ul.innerHTML = '';
    if (!cats.length) ul.innerHTML = '<li class="muted">データがありません</li>';
    cats.forEach(function (c) {
      var li = document.createElement('li');
      var pct = max > 0 ? Math.max(0, c[1]) / max * 100 : 0;
      li.innerHTML = '<div class="head"><span></span><span class="amt"></span></div><div class="track"><div class="fill"></div></div>';
      li.querySelector('.head span').textContent = c[0];
      li.querySelector('.amt').textContent = yen.format(c[1]) + (total > 0 ? '（' + Math.round(c[1] / total * 100) + '%）' : '');
      li.querySelector('.fill').style.width = pct + '%';
      ul.appendChild(li);
    });

    var onlyProblem = $('only-problem').checked;
    var shown = onlyProblem ? state.rows.filter(isProblem) : rows;
    $('tx-count').textContent = shown.length + ' 件';
    var list = $('tx-list');
    list.innerHTML = '';
    shown.forEach(function (r) { list.appendChild(txItem(r)); });

    var cs = new Set(P.DEFAULT_CATEGORIES.map(function (c) { return c[1]; }));
    state.rules.forEach(function (c) { if (c[1]) cs.add(c[1]); });
    state.rows.forEach(function (r) { if (r[C.category]) cs.add(r[C.category]); });
    $('category-options').innerHTML = '';
    cs.forEach(function (c) { var o = document.createElement('option'); o.value = c; $('category-options').appendChild(o); });
  }

  function txItem(r) {
    var li = document.createElement('li');
    var problem = isProblem(r);
    if (problem) li.className = 'problem';
    var merchant = document.createElement('div');
    merchant.className = 'merchant';
    merchant.textContent = r[C.merchant] || '（利用先不明）';
    var amount = document.createElement('div');
    amount.className = 'amount';
    if (typeof r[C.amount] === 'number') {
      amount.textContent = yen.format(r[C.amount]);
      if (r[C.amount] < 0) amount.classList.add('minus');
    } else {
      amount.innerHTML = '<span class="flag"></span>';
      amount.firstChild.textContent = r[C.amountRaw] ? r[C.amountRaw] + '（外貨・要確認）' : '金額不明';
    }
    var meta = document.createElement('div');
    meta.className = 'meta';
    meta.textContent = [String(r[C.usedAt] || r[C.receivedAt]).slice(5).replace('-', '/'), r[C.txType], r[C.source]].filter(Boolean).join(' ・ ');
    var cat = document.createElement('button');
    cat.className = 'cat' + (r[C.category] ? '' : ' none');
    cat.textContent = r[C.category] || '未分類';
    cat.addEventListener('click', function () { openEdit(r); });
    li.append(merchant, amount, meta, cat);
    return li;
  }

  function openEdit(row) {
    var dlg = $('edit');
    $('edit-merchant').textContent = row[C.merchant] || '（利用先不明）';
    $('edit-category').value = row[C.category] || '';
    $('edit-keyword').value = row[C.merchant] || '';
    $('edit-rule').checked = !!row[C.merchant];
    $('edit-keyword').hidden = !$('edit-rule').checked;
    dlg.returnValue = '';
    dlg.onclose = function () {
      if (dlg.returnValue !== 'ok') return;
      var category = $('edit-category').value.trim();
      var keyword = $('edit-rule').checked ? $('edit-keyword').value.trim() : '';
      if (!category) return;
      guard(function () { return saveCategory(row, category, keyword); });
    };
    dlg.showModal();
  }

  function status(msg, isError) {
    var el = $('status');
    el.hidden = !msg;
    el.textContent = msg || '';
    el.classList.toggle('error', !!isError);
  }

  function handleError(e) {
    console.error(e);
    status(e.message || String(e), true);
  }

  async function guard(fn) {
    try { await fn(); } catch (e) { handleError(e); }
  }

  function setBusy(b) {
    ['btn-import', 'btn-import-all', 'btn-reclassify'].forEach(function (id) { $(id).disabled = b; });
  }

  function updateAuthUi() {
    var loggedIn = !!state.token;
    $('btn-login').hidden = loggedIn;
    $('btn-import').hidden = !loggedIn;
  }

  async function start() {
    await ensureSpreadsheet();
    $('sheet-id').textContent = state.sheetId;
    $('sheet-link').href = 'https://docs.google.com/spreadsheets/d/' + state.sheetId + '/edit';
    status('読み込み中…');
    await loadData();
    $('welcome').hidden = true;
    $('main').hidden = false;
    render();
    status('');
  }

  // ---------------- イベント ----------------

  $('btn-login').addEventListener('click', function () {
    guard(async function () { await login(); updateAuthUi(); await start(); });
  });

  // トークン切れでもボタン操作内なら再ログインしてから実行する
  async function withAuth(fn) {
    if (!state.token) { await login(); updateAuthUi(); if (!state.sheetId) await start(); }
    try { await fn(); }
    catch (e) {
      if (e instanceof AuthError) { await login(); updateAuthUi(); await fn(); }
      else throw e;
    }
  }

  $('btn-import').addEventListener('click', function () { guard(function () { return withAuth(function () { return runImport(false); }); }); });
  $('btn-import-all').addEventListener('click', function () {
    $('menu').close();
    guard(function () { return withAuth(function () { return runImport(true); }); });
  });
  $('btn-reclassify').addEventListener('click', function () {
    $('menu').close();
    guard(function () { return withAuth(reclassify); });
  });
  $('btn-logout').addEventListener('click', logout);
  $('btn-menu').addEventListener('click', function () { $('menu').showModal(); });
  $('edit-rule').addEventListener('change', function () { $('edit-keyword').hidden = !this.checked; });
  $('only-problem').addEventListener('change', render);
  $('month-select').addEventListener('change', function () { state.month = this.value; localStorage.setItem(MONTH_KEY, state.month); render(); });
  $('prev-month').addEventListener('click', function () { var s = $('month-select'); s.selectedIndex++; s.dispatchEvent(new Event('change')); });
  $('next-month').addEventListener('click', function () { var s = $('month-select'); s.selectedIndex--; s.dispatchEvent(new Event('change')); });

  // ---------------- 起動 ----------------

  if (CFG.clientId.indexOf('YOUR_CLIENT_ID') === 0) {
    status('config.js の clientId を設定してください', true);
    $('btn-login').disabled = true;
    return;
  }
  state.token = loadToken();
  updateAuthUi();
  if (state.token) guard(start);
})();
