/**
 * mailedger - Google Apps Script 側
 *
 * 必要ファイル: Code.js（このファイル）と Parser.js（ルートの parser.js のコピー）
 * スクリプトプロパティ:
 *   SPREADSHEET_ID  … Pages で作成したスプレッドシートの ID（必須）
 *   QUERY           … Gmail 検索条件（省略時は Parser.js の DEFAULT_QUERY。Visa・JCB の通知と Anthropic の領収書）
 *
 * 使い方:
 *   1. setup() を一度実行 → 15分トリガー登録 + シート初期化
 *   2. 過去メールを GAS で取り込みたい場合は importAll() を実行（時間切れになると自動で続きを予約）
 */

// 検索条件は Parser.js の MailedgerParser.DEFAULT_QUERY（Pages と共通）
var SHEET_TX = 'transactions';
var SHEET_CAT = 'categories';
var SHEET_META = 'meta';
var TIME_BUDGET_MS = 4.5 * 60 * 1000; // GAS の実行上限 6 分に余裕を持たせる
var SHEET_LOCK_TTL_MS = 3 * 60 * 1000;

function props_() { return PropertiesService.getScriptProperties(); }
function query_() { return props_().getProperty('QUERY') || MailedgerParser.DEFAULT_QUERY; }

function ss_() {
  var id = props_().getProperty('SPREADSHEET_ID');
  if (!id) throw new Error('スクリプトプロパティ SPREADSHEET_ID を設定してください');
  return SpreadsheetApp.openById(id);
}

/** 初回セットアップ: トリガー登録とシート初期化 */
function setup() {
  ensureSheets_(ss_());
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'importRecent') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('importRecent').timeBased().everyMinutes(15).create();
  Logger.log('15分トリガーを登録しました');
}

/** 15分おき: 直近3日分を取り込む */
function importRecent() {
  var since = Date.now() - 3 * 24 * 3600 * 1000;
  withLocks_(function (ss) {
    var n = importThreads_(ss, '(' + query_() + ') newer_than:3d', 0, Date.now() + TIME_BUDGET_MS, since);
    Logger.log('importRecent: ' + n.added + ' 件追加');
  });
}

/** 過去メール全件取り込み（再開可能）。途中で時間切れになったら1分後に続きを自動実行 */
function importAll() {
  clearContinuation_();
  var start = Number(props_().getProperty('IMPORT_ALL_OFFSET') || 0);
  var done = false;
  withLocks_(function (ss) {
    var r = importThreads_(ss, query_(), start, Date.now() + TIME_BUDGET_MS, 0);
    Logger.log('importAll: offset ' + start + ' → ' + r.nextOffset + ', ' + r.added + ' 件追加');
    if (r.finished) {
      props_().deleteProperty('IMPORT_ALL_OFFSET');
      done = true;
    } else {
      props_().setProperty('IMPORT_ALL_OFFSET', String(r.nextOffset));
    }
  });
  if (!done) ScriptApp.newTrigger('importAll').timeBased().after(60 * 1000).create();
  else Logger.log('importAll: 完了');
}

/** 全件取り込みを最初からやり直す場合に実行 */
function resetImportAll() {
  props_().deleteProperty('IMPORT_ALL_OFFSET');
  clearContinuation_();
}

function clearContinuation_() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'importAll') ScriptApp.deleteTrigger(t);
  });
}

/**
 * スレッドを start から順に処理する。
 * Gmail は同じ件名のメールを1スレッドにまとめるので、メッセージ単位で重複判定する。
 */
function importThreads_(ss, query, start, deadline, sinceMs) {
  var sheet = ss.getSheetByName(SHEET_TX);
  var known = existingIds_(sheet);
  var rules = readRules_(ss);
  var PAGE = 50;
  var offset = start;
  var added = 0;
  var finished = false;

  while (Date.now() < deadline) {
    var threads = GmailApp.search(query, offset, PAGE);
    if (threads.length === 0) { finished = true; break; }
    var rows = [];
    for (var i = 0; i < threads.length; i++) {
      var msgs = threads[i].getMessages();
      for (var j = 0; j < msgs.length; j++) {
        var m = msgs[j];
        var id = m.getId();
        if (known[id]) continue;
        if (sinceMs && m.getDate().getTime() < sinceMs) continue;
        if (!MailedgerParser.isTarget(m.getFrom(), m.getSubject())) continue;
        rows.push(MailedgerParser.toRow(id, m.getDate(), m.getBody(), m.getSubject(), rules, 'gas'));
        known[id] = true;
      }
    }
    appendRows_(sheet, rows);
    added += rows.length;
    offset += threads.length;
    if (threads.length < PAGE) { finished = true; break; }
  }
  return { added: added, nextOffset: offset, finished: finished };
}

function existingIds_(sheet) {
  var last = sheet.getLastRow();
  var map = {};
  if (last < 2) return map;
  sheet.getRange(2, 1, last - 1, 1).getValues().forEach(function (r) { if (r[0]) map[r[0]] = true; });
  return map;
}

function readRules_(ss) {
  var sh = ss.getSheetByName(SHEET_CAT);
  var last = sh.getLastRow();
  if (last < 2) return [];
  return sh.getRange(2, 1, last - 1, 2).getValues().filter(function (r) { return r[0]; });
}

function appendRows_(sheet, rows) {
  if (!rows.length) return;
  var start = sheet.getLastRow() + 1;
  var range = sheet.getRange(start, 1, rows.length, MailedgerParser.HEADER.length);
  // 日付などが自動変換されないよう文字列書式に。金額列(F)だけ数値
  range.setNumberFormat('@');
  sheet.getRange(start, MailedgerParser.COL.amount + 1, rows.length, 1).setNumberFormat('0');
  range.setValues(rows);
}

/** 同じ messageId の行を削除（最初の1行を残す）。ロック内でのみ呼ぶ */
function dedupe_(sheet) {
  var last = sheet.getLastRow();
  if (last < 2) return 0;
  var ids = sheet.getRange(2, 1, last - 1, 1).getValues();
  var seen = {};
  var del = [];
  for (var i = 0; i < ids.length; i++) {
    var id = ids[i][0];
    if (!id) continue;
    if (seen[id]) del.push(i + 2); else seen[id] = true;
  }
  for (var k = del.length - 1; k >= 0; k--) sheet.deleteRow(del[k]);
  return del.length;
}

/**
 * GAS 同士は LockService、GAS とブラウザの間は meta シートのロックで排他する。
 * 万一すり抜けても最後に dedupe_ で重複を除去する。
 */
function withLocks_(fn) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(30 * 1000)) { Logger.log('別の実行中のためスキップ'); return; }
  var ss = ss_();
  ensureSheets_(ss);
  var token = Utilities.getUuid();
  try {
    if (!acquireSheetLock_(ss, token)) { Logger.log('ブラウザ側が取り込み中のためスキップ'); return; }
    try {
      fn(ss);
      var removed = dedupe_(ss.getSheetByName(SHEET_TX));
      if (removed) Logger.log('重複 ' + removed + ' 行を削除');
    } finally {
      releaseSheetLock_(ss, token);
    }
  } finally {
    lock.releaseLock();
  }
}

function acquireSheetLock_(ss, token) {
  var meta = ss.getSheetByName(SHEET_META);
  for (var attempt = 0; attempt < 10; attempt++) {
    var v = meta.getRange('B1:C1').getValues()[0];
    var owner = v[0], expires = Number(v[1]) || 0;
    if (!owner || expires < Date.now()) {
      meta.getRange('B1:C1').setValues([[token, Date.now() + SHEET_LOCK_TTL_MS]]);
      SpreadsheetApp.flush();
      Utilities.sleep(1500);
      if (meta.getRange('B1').getValue() === token) return true;
    }
    Utilities.sleep(3000);
  }
  return false;
}

function releaseSheetLock_(ss, token) {
  var meta = ss.getSheetByName(SHEET_META);
  if (meta.getRange('B1').getValue() === token) meta.getRange('B1:C1').clearContent();
}

/** シートがなければ作る（Pages で作成済みなら何もしない） */
function ensureSheets_(ss) {
  var tx = ss.getSheetByName(SHEET_TX);
  if (!tx) {
    tx = ss.getSheets().length === 1 && ss.getSheets()[0].getLastRow() === 0
      ? ss.getSheets()[0].setName(SHEET_TX) : ss.insertSheet(SHEET_TX);
  }
  if (tx.getLastRow() === 0) tx.appendRow(MailedgerParser.HEADER);
  var cat = ss.getSheetByName(SHEET_CAT) || ss.insertSheet(SHEET_CAT);
  if (cat.getLastRow() === 0) {
    cat.getRange(1, 1, 1, 2).setValues([['キーワード', 'カテゴリ']]);
    var d = MailedgerParser.DEFAULT_CATEGORIES;
    cat.getRange(2, 1, d.length, 2).setValues(d);
  }
  var meta = ss.getSheetByName(SHEET_META) || ss.insertSheet(SHEET_META);
  if (meta.getRange('A1').getValue() === '') meta.getRange('A1').setValue('lock');
}
