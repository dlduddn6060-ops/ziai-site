// stats 집계 공용 헬퍼 — report.js(실시간 증가)·reports.js(조회·백필)가 같이 씀.
// stats/{yyyy-MM-dd} 문서 = { total, action:{..}, verdict:{..}, app:{..} } (KST 날짜 기준).
// 라벨만 집계 — 원문 0.

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

// Firestore 맵 키로 안전하게: '.'→'_'(지시서), 그 외 필드경로 특수문자도 '_'. 빈 값은 '(없음)'.
function key(v) {
  const s = (v == null ? '' : String(v)).trim();
  if (!s) return '(없음)';
  return s.replace(/[.~*/\[\]`]/g, '_').slice(0, 200);
}

// KST(UTC+9) 날짜 문자열.
function kstDay(ms) {
  const d = new Date(ms + 9 * 3600 * 1000);
  return d.toISOString().slice(0, 10);
}

// "yyyy-MM-dd" KST 하루 시작 → epoch ms.
function kstStartMs(day) {
  return Date.parse(day + 'T00:00:00+09:00');
}

function isValidDay(day) {
  if (typeof day !== 'string' || !DAY_RE.test(day)) return false;
  const ms = Date.parse(day + 'T00:00:00Z');
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === day;
}

// ── [말투3] 질문·제안·음성 대답 라벨 — signals는 고정 어휘만(askType·variant·suggestType·voiceResult). ──
// 앱은 어휘 밖 값을 아예 만들지 않지만, 서버도 방어적으로 같은 어휘만 통과시킨다(그 밖의 문자열은 저장 안 함).
const ASK_ACTIONS = ['ask_shown', 'ask_acted', 'ask_ignored'];
const SUGGEST_ACTIONS = ['suggest_shown', 'suggest_acted', 'suggest_dismissed'];
const LABEL_ACTIONS = [...ASK_ACTIONS, ...SUGGEST_ACTIONS, 'voice_answer'];
const ASK_TYPES = ['contact', 'missed', 'otp', 'pay', 'payfail', 'withdraw', 'civic', 'event', 'group', 'safety'];
const SUGGEST_TYPES = ['reply', 'otp', 'missed'];
const VOICE_RESULTS = ['yes', 'no', 'other', 'none'];

// "askType=missed,variant=2" → { askType:'missed', variant:2 } (어휘 밖이면 null). 액션마다 필요한 키만 본다.
function parseLabelSignals(action, signals) {
  if (!LABEL_ACTIONS.includes(action)) return null;
  const kv = {};
  String(signals == null ? '' : signals).split(',').forEach((p) => {
    const i = p.indexOf('=');
    if (i > 0) kv[p.slice(0, i).trim()] = p.slice(i + 1).trim();
  });
  if (ASK_ACTIONS.includes(action)) {
    const variant = Number(kv.variant);
    if (!ASK_TYPES.includes(kv.askType) || !Number.isInteger(variant) || variant < 1 || variant > 3) return null;
    return { askType: kv.askType, variant, normalized: 'askType=' + kv.askType + ',variant=' + variant };
  }
  if (SUGGEST_ACTIONS.includes(action)) {
    if (!SUGGEST_TYPES.includes(kv.suggestType)) return null;
    return { suggestType: kv.suggestType, normalized: 'suggestType=' + kv.suggestType };
  }
  if (!VOICE_RESULTS.includes(kv.voiceResult)) return null;
  return { voiceResult: kv.voiceResult, normalized: 'voiceResult=' + kv.voiceResult };
}

// 질문 성과 키 — "missed:2:shown" (askType:variant:shown|acted|ignored). Firestore 맵 키에 안전한 문자만.
function askStatKey(ev) {
  if (!ASK_ACTIONS.includes(ev.action)) return null;
  const p = parseLabelSignals(ev.action, ev.signals);
  if (!p) return null;
  return p.askType + ':' + p.variant + ':' + ev.action.slice(4); // 'ask_shown' → 'shown'
}

// 이벤트 1건이 stats에 더하는 양 — ignore_daily는 count만큼, 나머지는 1.
function weight(ev) {
  if (ev.action === 'ignore_daily') {
    const n = Number(ev.count);
    return Number.isInteger(n) && n > 0 ? n : 0;
  }
  return 1;
}

// 이벤트가 속하는 stats 날짜 — ignore_daily는 앱이 보낸 집계 날짜(day), 나머지는 수신 시각(KST).
function statsDay(ev, createdMs) {
  if (ev.action === 'ignore_daily' && isValidDay(ev.day)) return ev.day;
  return kstDay(createdMs);
}

// 순수 합산(메모리) — 백필·조회 공용. into = { total, action, verdict, app }.
function addTo(into, ev, n) {
  into.total = (into.total || 0) + n;
  const ak = askStatKey(ev);
  if (ak) {
    into.ask = into.ask || {};
    into.ask[ak] = (into.ask[ak] || 0) + n;
  }
  for (const [field, val] of [['action', ev.action], ['verdict', ev.ziVerdict], ['app', ev.app]]) {
    into[field] = into[field] || {};
    const k = key(val);
    into[field][k] = (into[field][k] || 0) + n;
  }
  return into;
}

// 실시간 증가용 — set(merge)에 넣을 FieldValue.increment 중첩 객체.
function incrementDoc(FieldValue, ev, n) {
  const doc = {
    total: FieldValue.increment(n),
    action: { [key(ev.action)]: FieldValue.increment(n) },
    verdict: { [key(ev.ziVerdict)]: FieldValue.increment(n) },
    app: { [key(ev.app)]: FieldValue.increment(n) },
  };
  const ak = askStatKey(ev);
  if (ak) doc.ask = { [ak]: FieldValue.increment(n) }; // [말투3] 질문 성과 표(askType × 변형 × 노출·실행·무시)
  return doc;
}

// stats 문서 여러 개 합산.
function mergeStats(docs) {
  const out = { total: 0, action: {}, verdict: {}, app: {}, ask: {} };
  for (const s of docs) {
    out.total += Number(s.total) || 0;
    for (const f of ['action', 'verdict', 'app', 'ask']) {
      for (const [k, v] of Object.entries(s[f] || {})) out[f][k] = (out[f][k] || 0) + (Number(v) || 0);
    }
  }
  return out;
}

module.exports = {
  key, kstDay, kstStartMs, isValidDay, weight, statsDay, addTo, incrementDoc, mergeStats,
  LABEL_ACTIONS, parseLabelSignals, askStatKey,
};
