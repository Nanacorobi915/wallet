const API_URL = 'https://script.google.com/macros/s/AKfycby8CJfMgXbzI74Ju_RfDFhGhXojCVt1vinPBpH4Z40jvXLYZ3da5BZgBoOKFUuQF4QKxg/exec';
const prefix = 'wallet_record_';
const totalPrefix = 'wallet_total_';
const sheetKey = 'wallet_sheet_url';
const lastSentKey = 'wallet_last_sent';
const noticeKey = 'wallet_notice';   // 台帳からの知らせ（サブスクの確認など・#111）
// 送れないまま、この時間を過ぎた記録があれば、ホームに出して知らせる（12/10 七転さん「記録シートに記録されていない」）
export const staleMs = 10 * 60 * 1000;
const maxAmount = 99_999_999;
const evaluations = new Set(['投資', '消費', '浪費']);
export const undoMs = 4000;
// 閉じる瞬間に keepalive で同時に送るのはこの件数まで（送信中の分も数える）。
// 圏外でたまった記録を一度に送ると、keepalive の合計 64KB と台帳のロック待ち 10 秒に当たる。
// 残りは端末に残し、次に開いたとき（つながったとき）に同じ登録IDで送る。
export const keepaliveMax = 3;
const dateFormat = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit',
});
export const today = () => dateFormat.format(new Date());

function validRecordDate(date) {
  return typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)
    && date >= '2000-01-01' && date <= today()
    && new Date(date + 'T00:00:00Z').getUTCDate() === Number(date.slice(8));
}

export function normalizeAmountDigits(value) {
  return value.replace(/[０-９]/g, (digit) => String(digit.charCodeAt(0) - '０'.charCodeAt(0)));
}

export function isWalletAmount(value) {
  return Number.isInteger(value) && value >= 1 && value <= maxAmount;
}

function recordAmount(value) {
  if (typeof value === 'string') {
    const digits = normalizeAmountDigits(value.trim());
    value = /^\d+$/.test(digits) ? Number(digits) : NaN;
  }
  if (!isWalletAmount(value)) throw new Error('金額を正しく入力してください');
  return value;
}

export function createWalletSync({ changed, storage = localStorage }) {
  const live = /(?:^|\.)github\.io$/.test(location.hostname) || new URLSearchParams(location.search).get('live') === '1';
  const read = (key) => JSON.parse(storage.getItem(key) || 'null');
  const put = (row) => storage.setItem(prefix + row.id, JSON.stringify(row));
  const get = (id) => read(prefix + id);
  const pin = () => storage.getItem('wallet_pin') || '';
  const appending = new Set();
  // この画面で始めた要求の通し番号（台帳の合計の新旧と、送信中の分の重ね方を決める）
  let callSeq = 0;
  const sendSeq = new Map();       // 送信中の登録ID -> その要求の番号
  const storedAt = new Map();      // 月 -> 合計を保存した時点で始めていた要求の番号
  const baselineFrom = new Map();  // 月 -> 保存した合計を返した要求の番号
  let heldId, timer, running = false, refresh = true, retryDelay = 0, failure = '';

  function records() {
    const rows = [];
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key?.startsWith(prefix)) {
        const row = read(key);
        if (row) rows.push(row);
      }
    }
    return rows.sort((a, b) => a.createdAt - b.createdAt);
  }

  function add(fields) {
    const amount = recordAmount(fields.amount);
    if (!validRecordDate(fields.date)) throw new Error('日付を正しく入力してください');
    if (!evaluations.has(fields.eval)) throw new Error('評価を選んでください');
    const tag = fields.tag ?? '';
    if (typeof tag !== 'string') throw new Error('分類を正しく入力してください');
    const createdAt = Date.now();
    const id = 'w-' + crypto.randomUUID().replaceAll('-', '');
    const row = { ...fields, amount, tag: tag.trim(), id, createdAt, readyAt: createdAt + 30000 };
    put(row);
    heldId = id;
    return row;
  }

  function holdForUndo({ id }) {
    const row = get(id);
    if (!row || heldId !== id || row.sent || row.attempted || row.deleted) return;
    put({ ...row, readyAt: Date.now() + undoMs });
  }

  // 記録した日を直す（取り消せる 4 秒のあいだ＝まだ送っていない記録だけ）。未来の日・実在しない日は断る。
  // 送る日付は記録そのものの date なので、直した日がそのまま API（appendExpense の date）へ届く
  function setDate(id, date) {
    const row = get(id);
    if (!row || heldId !== id || row.sent || row.attempted || row.deleted) return false;
    if (!validRecordDate(date)) return false;
    put({ ...row, date });
    return true;
  }

  function release() {
    heldId = null;
    wake();
  }

  // 送る前の記録は端末から消すだけ。送った（送りかけた）記録は「消す」印を付けて残し、
  // つながったときに台帳からも外す（12/6 七転さん「クラウド保存」）。
  function discard(id) {
    const row = get(id);
    if (!row) return;
    if (heldId === id) heldId = null;
    if (row.attempted || row.sent) {
      put({ ...row, hidden: true, deleted: true });
      wake();
    } else {
      storage.removeItem(prefix + id);
    }
  }

  async function call(fn, payload = {}, { keepalive = false } = {}) {
    const controller = new AbortController();
    const limit = setTimeout(() => controller.abort(), 30000);
    try {
      const res = await fetch(API_URL, {
        method: 'POST', body: JSON.stringify({ fn, token: pin(), payload }), signal: controller.signal,
        ...(keepalive ? { keepalive: true } : {}),
      });
      if (!res.ok) throw new Error('財布 API に接続できません');
      return await res.json();
    } catch {
      throw new Error('台帳から応答を受け取れませんでした');
    } finally {
      clearTimeout(limit);
    }
  }

  function awaiting() {
    return records().filter((row) => !row.sent && !row.deleted);
  }

  function deletions() {
    return records().filter((row) => row.deleted);
  }

  // 今月の合計 = 台帳の合計（最後に受け取った値）＋まだ送っていない記録 − 送ったが消した記録。
  // 台帳の値をまだ受け取っていない月は、この端末の記録だけで数える。
  // 送信中の記録は、その送信より後に始めた要求の合計を受け取ったら重ねない
  // （2 件同時に送って後の応答が先に届くと、その合計に前の 1 件が入っていて二重に数えてしまう）。
  function totals(month) {
    const baseline = read(totalPrefix + month);
    const from = baselineFrom.get(month) || 0;
    const mayInclude = (row) => appending.has(row.id) && sendSeq.has(row.id) && from > sendSeq.get(row.id);
    const sums = { 投資: baseline?.toshi || 0, 消費: baseline?.shohi || 0, 浪費: baseline?.rohi || 0 };
    sums.合計 = baseline ? (Number.isFinite(baseline.total) ? baseline.total : sums.投資 + sums.消費 + sums.浪費) : 0;
    for (const row of records()) {
      if (!row.date.startsWith(month)) continue;
      let sign = 0;
      if (row.deleted) sign = baseline && row.sent ? -1 : 0;
      else if (!baseline) sign = 1;
      else if (!row.sent && !mayInclude(row)) sign = 1;
      if (!sign) continue;
      if (evaluations.has(row.eval)) sums[row.eval] += sign * row.amount;
      sums.合計 += sign * row.amount;
    }
    return sums;
  }

  function sheetUrl() {
    const url = storage.getItem(sheetKey) || '';
    return /^https:\/\/docs\.google\.com\/spreadsheets\//.test(url) ? url : '';
  }

  // 番号の大きい合計だけを受ける（逆順に届いた古い合計で戻さない）。
  // ただし、保存したあとに始めた要求の応答は、番号が下がっていても受け入れる。
  // 台帳はその要求を保存の後に数えているので古くはなく、番号が下がったのは
  // Code.gs の WALLET_TOTALS_REVISION が振り直されたため（受けないと、この端末は合計を二度と更新できない）。
  function setTotals(month, { totals, totalsRevision }, seq = 0) {
    if (!totals) return;
    const key = totalPrefix + month;
    const previous = read(key)?.revision;
    const revision = Number.isSafeInteger(totalsRevision) ? totalsRevision : undefined;
    const startedAfterStore = seq > (storedAt.get(month) || 0);
    if (previous !== undefined && (revision === undefined || (revision <= previous && !startedAfterStore))) return;
    storage.setItem(key, JSON.stringify({ ...totals, revision }));
    storedAt.set(month, callSeq);
    baselineFrom.set(month, seq);
  }

  function recordFailure(problem) {
    if (failure === 'unauthorized') return;
    failure = problem;
    retryDelay = Math.min(retryDelay * 2 || 5000, 60000);
  }

  async function flush() {
    if (!live || running || !pin() || navigator.onLine === false || failure === 'unauthorized') return;
    running = true;
    failure = '';
    let problem = '';
    try {
      for (const pending of records().filter((row) => row.deleted || !row.sent)) {
        const row = get(pending.id);
        if (!row || appending.has(row.id)) continue;
        if (row.deleted) {
          // 同じ登録IDの行が台帳に無ければ、台帳は何もせずに済んだと返す（何度送ってもよい）
          try {
            const seq = ++callSeq;
            const result = await call('deleteExpense', { requestId: row.id, date: row.date });
            if (!result?.ok) {
              problem = result?.error || '台帳から外せたか確認できません';
              break;
            }
            setTotals(row.date.slice(0, 7), result, seq);
            storage.removeItem(prefix + row.id);
          } catch (error) {
            problem = error.message;
            break;
          }
          continue;
        }
        if (row.sent || row.id === heldId || row.readyAt > Date.now()) continue;
        try {
          await sendAppend(row);
        } catch (error) {
          problem = error.message;
          break;
        }
      }
      if (refresh && !problem && !awaiting().some((row) => row.attempted) && !deletions().length) {
        try {
          const seq = ++callSeq;
          const meta = await call('getFormMeta');
          if (meta?.error) problem = meta.error;
          else if (meta?.today) {
            setTotals(meta.today.slice(0, 7), meta, seq);
            if (typeof meta.sheetUrl === 'string') storage.setItem(sheetKey, meta.sheetUrl);
            storage.setItem(noticeKey, typeof meta.notice === 'string' ? meta.notice.slice(0, 200) : '');
            refresh = false;
          }
        } catch (error) {
          problem = error.message;
        }
      }
    } finally {
      running = false;
      if (problem) recordFailure(problem);
      else if (!failure) retryDelay = 0;
      changed();
      schedule();
    }
  }

  function appendPayload(row) {
    return {
      requestId: row.id, date: row.date, item: row.title, price: String(row.amount),
      shito: row.entity, kanjo: row.entity === '個人' ? '個人' : '', hyoka: row.eval,
      tag: row.tag, method: row.method, deferred: true,
    };
  }

  // 届いた印。応答を待つあいだに消された記録は、消す印を残したまま「送った」にする（あとで表から外す）
  function markSent(row, result, seq) {
    setTotals(row.date.slice(0, 7), result, seq);
    const current = get(row.id);
    if (current) put({ ...current, sent: true });
    storage.setItem(lastSentKey, String(Date.now()));
  }

  function sendAppend(row, { keepalive = false } = {}) {
    put({ ...row, attempted: true });
    appending.add(row.id);
    const seq = ++callSeq;
    sendSeq.set(row.id, seq);
    return call('appendExpense', appendPayload(row), { keepalive })
      .then((result) => {
        if (!result?.ok) throw new Error(result?.error || '登録結果を確認できません');
        markSent(row, result, seq);
      })
      .finally(() => { appending.delete(row.id); sendSeq.delete(row.id); });
  }

  // 12/10 七転さん「入力をしてからリアルタイムでリストにも送られると素晴らしい」:
  // 画面を閉じる・ほかのアプリへ移る瞬間に、まだ送っていない記録を keepalive で送り切る。
  // iPhone は裏へ回ったページのタイマーを止めるので、4 秒の取り消しを待っていた記録が次に開くまで表に届かなかった。
  // 同じ登録IDで何度送っても表は 1 行だけ（Code.gs の appendExpense が登録IDで弾く）。
  function sendBeforeHide() {
    heldId = null;
    if (!live || !pin() || navigator.onLine === false || failure === 'unauthorized') return 0;
    let sentCount = 0;
    for (const pending of records()) {
      if (pending.sent || pending.deleted || appending.has(pending.id)) continue;
      if (appending.size >= keepaliveMax) break;   // 残りは端末に残し、次に開いたとき同じ登録IDで送る
      const row = { ...pending, readyAt: Math.min(pending.readyAt || 0, Date.now()) };
      sentCount++;
      sendAppend(row, { keepalive: true })
        .catch((error) => recordFailure(error.message))
        .finally(() => { changed(); schedule(); });
    }
    return sentCount;
  }

  function schedule() {
    clearTimeout(timer);
    if (!live || running || !pin() || navigator.onLine === false || failure === 'unauthorized') return;
    const next = deletions().some((row) => !appending.has(row.id)) ? Date.now()
      : Math.min(...awaiting().filter((row) => row.id !== heldId && !appending.has(row.id)).map((row) => row.readyAt));
    if (Number.isFinite(next) || (retryDelay && !appending.size)) {
      timer = setTimeout(flush, Math.max(retryDelay, Number.isFinite(next) ? next - Date.now() : 0));
    }
  }

  function wake() {
    clearTimeout(timer);
    void flush();
  }

  // 開き直したとき・つながったときは、前に「PIN が合わない」と言われていても、保存してある PIN でもう一度試す。
  // 表の側の PIN を直したあと、スマホで PIN を打ち直さなくても送れるように（PIN は七転さんが入れ直すまで消さない）
  function resume() {
    refresh = true;
    if (failure === 'unauthorized') failure = '';
    wake();
  }

  function setPin(value) {
    storage.setItem('wallet_pin', value);
    failure = '';
    resume();
  }

  function lastSent() {
    const at = Number(storage.getItem(lastSentKey));
    if (!at) return '';
    const md = new Intl.DateTimeFormat('ja-JP', {
      timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit',
    }).format(new Date(at));
    return ` 最後に表へ届いたのは ${md}。`;
  }

  function status() {
    if (!live) return 'プレビュー。記録はこの端末に保存します。';
    const count = awaiting().length + deletions().length;
    if (!pin()) return `PIN を入力してください。送信待ち ${count} 件。`;
    if (failure === 'unauthorized') return `PIN が合いません。入れ直してください。送信待ち ${count} 件。`;
    if (failure) return `送信待ち ${count} 件。${failure}${lastSent()}`;
    return (count ? `送信待ち ${count} 件。つながると自動で送ります。` : '送信待ちの記録はありません。') + lastSent();
  }

  // ホームに出す知らせ。表へ届いていない記録があるのに黙っていると、表に無いことに気づけない（12/10）。
  // 出すのは「PIN が無い・合わない」「送ると失敗が返った」「送れないまま 10 分を過ぎた」の 3 つ。
  // 圏外で待っているだけのとき・取り消しを待っている記録は出さない（つながれば自動で送る）。
  function alert() {
    if (!live) return '';
    const waiting = awaiting().filter((row) => row.id !== heldId);
    const count = waiting.length + deletions().length;
    if (!pin()) return count ? `PIN が未入力で、${count} 件が表に届いていません` : 'PIN を入れると、記録が表に保存されます';
    if (failure === 'unauthorized') return count ? `PIN が合わず、${count} 件が表に届いていません` : 'PIN が合いません。i のボタンから PIN を入れ直してください';
    if (!count) return '';
    if (failure) return `${count} 件が表に届いていません`;
    if (navigator.onLine === false) return '';
    const now = Date.now();
    const stale = waiting.some((row) => now - Math.max(row.createdAt || 0, row.readyAt || 0) > staleMs);
    return stale ? `${count} 件が表に届いていません` : '';
  }

  // ホームの合計の下に出す小さな印（静かな灰色の 1 語）。知らせ（alert）が出ているときは出さない。
  function mark() {
    if (!live || !pin() || failure || alert()) return '';
    const waiting = awaiting().filter((row) => row.id !== heldId).length + deletions().length;
    if (waiting) return navigator.onLine === false ? '圏外。つながったら表へ送ります' : '表へ送っています';
    return storage.getItem(lastSentKey) ? '表に保存済み' : '';
  }

  // 台帳からの知らせ（同期の警告が無いときに同じ欄へ出す）
  function notice() {
    return live ? storage.getItem(noticeKey) || '' : '';
  }

  return { add, holdForUndo, setDate, release, discard, records, totals, sheetUrl, notice, wake, resume, setPin, status, alert, mark, sendBeforeHide,
    needsPin: () => live && (!pin() || failure === 'unauthorized'), live };
}

// ---- 12/9 七転さん「自動的にアップデートが配信される」: 新しい版を見つけたら、手を止めない形で読み直す ----
// 流れ: 開いたとき・前面に戻ったときに sw.js を取り直す → 新しい sw が入って引き継ぐ（controllerchange）
//       → 入力の途中（isBusy）でなければすぐ 1 回だけ読み直す。途中なら、ホームに戻った（settled）ときに読み直す。
// 記録の送信の列は localStorage にあるので、読み直しても残る。
export function createAutoUpdate({ navigator, document, isBusy, reload, secure = true, pollMs = 2000, setTimer }) {
  const container = navigator?.serviceWorker;
  let registration = null, stale = false, reloaded = false;
  const hadController = !!container?.controller;

  function settled() {
    if (!stale || reloaded || isBusy()) return false;
    reloaded = true;
    reload();
    return true;
  }

  function check() {
    if (!registration) return Promise.resolve();
    return Promise.resolve().then(() => registration.update()).catch(() => {});
  }

  function start() {
    if (!container || !secure) return Promise.resolve();
    // 初めて入れたとき（controller なし）の引き継ぎは古い版からの切り替えではないので読み直さない
    container.addEventListener('controllerchange', () => {
      if (!hadController) return;
      stale = true;
      settled();
    });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) return;
      check();
      settled();
    });
    if (setTimer) setTimer(settled, pollMs);
    return container.register('./sw.js', { updateViaCache: 'none' })
      .then((reg) => { registration = reg; return check(); })
      .catch((error) => { console.warn('オフライン用の画面を保存できませんでした', error); });
  }

  return { start, check, settled, get stale() { return stale; }, get reloaded() { return reloaded; } };
}
