const API_URL = 'https://script.google.com/macros/s/AKfycby8CJfMgXbzI74Ju_RfDFhGhXojCVt1vinPBpH4Z40jvXLYZ3da5BZgBoOKFUuQF4QKxg/exec';
const prefix = 'wallet_record_';
const totalPrefix = 'wallet_total_';
const sheetKey = 'wallet_sheet_url';
const lastSentKey = 'wallet_last_sent';
// 送れないまま、この時間を過ぎた記録があれば、ホームに出して知らせる（12/10 七転さん「記録シートに記録されていない」）
export const staleMs = 10 * 60 * 1000;
const maxAmount = 99_999_999;
const evaluations = new Set(['投資', '消費', '浪費']);
export const undoMs = 4000;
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

  function holdForUndo(row) {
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

  async function call(fn, payload = {}) {
    const controller = new AbortController();
    const limit = setTimeout(() => controller.abort(), 30000);
    try {
      const res = await fetch(API_URL, {
        method: 'POST', body: JSON.stringify({ fn, token: pin(), payload }), signal: controller.signal,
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
  function totals(month) {
    const baseline = read(totalPrefix + month);
    const sums = { 投資: baseline?.toshi || 0, 消費: baseline?.shohi || 0, 浪費: baseline?.rohi || 0 };
    sums.合計 = baseline ? (Number.isFinite(baseline.total) ? baseline.total : sums.投資 + sums.消費 + sums.浪費) : 0;
    for (const row of records()) {
      if (!row.date.startsWith(month)) continue;
      let sign = 0;
      if (row.deleted) sign = baseline && row.sent ? -1 : 0;
      else if (!baseline || !row.sent) sign = 1;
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

  function setTotals(month, value) {
    storage.setItem(totalPrefix + month, JSON.stringify(value || {}));
  }

  async function flush() {
    if (!live || running || !pin() || navigator.onLine === false || failure === 'unauthorized') return;
    running = true;
    let problem = '';
    try {
      for (const pending of records().filter((row) => row.deleted || !row.sent)) {
        const row = get(pending.id);
        if (!row) continue;
        if (row.deleted) {
          // 同じ登録IDの行が台帳に無ければ、台帳は何もせずに済んだと返す（何度送ってもよい）
          try {
            const result = await call('deleteExpense', { requestId: row.id, date: row.date });
            if (!result?.ok) {
              problem = result?.error || '台帳から外せたか確認できません';
              break;
            }
            if (result.totals) setTotals(row.date.slice(0, 7), result.totals);
            storage.removeItem(prefix + row.id);
          } catch (error) {
            problem = error.message;
            break;
          }
          continue;
        }
        if (row.sent || row.id === heldId || row.readyAt > Date.now()) continue;
        try {
          put({ ...row, attempted: true });
          const result = await call('appendExpense', {
            requestId: row.id, date: row.date, item: row.title, price: String(row.amount),
            shito: row.entity, kanjo: row.entity === '個人' ? '個人' : '', hyoka: row.eval,
            tag: row.tag, method: row.method, deferred: true,
          });
          if (!result?.ok) {
            problem = result?.error || '登録結果を確認できません';
            break;
          }
          if (result.totals) setTotals(row.date.slice(0, 7), result.totals);
          put({ ...get(row.id), sent: true });
          storage.setItem(lastSentKey, String(Date.now()));
        } catch (error) {
          problem = error.message;
          break;
        }
      }
      if (refresh && !problem && !awaiting().some((row) => row.attempted) && !deletions().length) {
        try {
          const meta = await call('getFormMeta');
          if (meta?.error) problem = meta.error;
          else if (meta?.today) {
            setTotals(meta.today.slice(0, 7), meta.totals);
            if (typeof meta.sheetUrl === 'string') storage.setItem(sheetKey, meta.sheetUrl);
            refresh = false;
          }
        } catch (error) {
          problem = error.message;
        }
      }
    } finally {
      running = false;
      failure = problem;
      retryDelay = problem ? Math.min(retryDelay * 2 || 5000, 60000) : 0;
      changed();
      schedule();
    }
  }

  function schedule() {
    clearTimeout(timer);
    if (!live || !pin() || navigator.onLine === false || failure === 'unauthorized') return;
    const next = deletions().length ? Date.now()
      : Math.min(...awaiting().filter((row) => row.id !== heldId).map((row) => row.readyAt));
    if (retryDelay || Number.isFinite(next)) {
      timer = setTimeout(flush, Math.max(retryDelay, Number.isFinite(next) ? next - Date.now() : 0));
    }
  }

  function wake() {
    clearTimeout(timer);
    void flush();
  }

  function resume() {
    refresh = true;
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

  return { add, holdForUndo, setDate, release, discard, records, totals, sheetUrl, wake, resume, setPin, status, alert,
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
