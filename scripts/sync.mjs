// 식약처 · 심평원 공공데이터를 받아 웹사이트용 데이터 파일(public/data/*.json)을 만듭니다.
// GitHub Actions에서 실행됩니다. 필요한 환경변수:
//   DATA_GO_KR_KEY  공공데이터포털 일반 인증키(Decoding)
//   SITE_URL        (선택) 이전 데이터를 가져올 웹사이트 주소. 예: https://내프로젝트.web.app
//   REUSE_ONLY=1    (선택) API를 부르지 않고 이전 데이터만 가져옵니다(화면만 고쳤을 때).
import { mkdir, writeFile } from 'node:fs/promises';

const OUT = new URL('../public/data/', import.meta.url);
const KEY_RAW = (process.env.DATA_GO_KR_KEY || '').trim();
const SITE = (process.env.SITE_URL || '').replace(/\/$/, '');
const REUSE_ONLY = process.env.REUSE_ONLY === '1';
const API_BASE = process.env.API_BASE || 'https://apis.data.go.kr'; // 테스트용으로만 바꿉니다
const START = Date.now();
const BUDGET_MS = +(process.env.TIME_BUDGET_MIN || 300) * 60e3; // 전체 작업 시간 한도

let KEY = KEY_RAW;
try { if (/%[0-9A-F]{2}/i.test(KEY_RAW)) KEY = decodeURIComponent(KEY_RAW); } catch {}

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (s) => String(s ?? '').trim().toLowerCase().replace(/\s+/g, '');
const permitKey = (c) => norm(c).replace(/[^0-9a-z가-힣-]/gi, '');
const timeLeft = () => BUDGET_MS - (Date.now() - START);

async function pmap(arr, n, fn) {
  const out = new Array(arr.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, arr.length) }, async () => {
    while (i < arr.length) { const k = i++; out[k] = await fn(arr[k], k); }
  }));
  return out;
}

// ---------- 응답 해석 ----------
class ApiError extends Error { constructor(m, fatal) { super(m); this.fatal = fatal; } }
function apiErr(t) {
  if (/SERVICE_KEY_IS_NOT_REGISTERED/i.test(t)) return new ApiError('인증키가 등록되지 않았거나 이 API에 연결되지 않았습니다', true);
  if (/LIMITED_NUMBER_OF_SERVICE_REQUESTS/i.test(t)) return new ApiError('오늘 쓸 수 있는 API 호출 횟수를 다 썼습니다', true);
  if (/SERVICE_ACCESS_DENIED/i.test(t)) return new ApiError('이 API에 활용신청이 되어 있지 않습니다', true);
  if (/DEADLINE_HAS_EXPIRED/i.test(t)) return new ApiError('인증키 사용 기간이 끝났습니다', true);
  if (/NO_OPENAPI_SERVICE|<!doctype html|<html/i.test(t)) return new ApiError('NO_SERVICE');
  const mx = t.match(/numOfRows\s*maximum\s*is\s*=?\s*\[?\s*(\d+)/i);
  if (mx) { const e = new ApiError('MAXROWS'); e.max = +mx[1]; return e; }
  if (/ResourceLimit|SERVICETIMEOUT|<resultCode>99</i.test(t)) return new ApiError('BUSY');
  return null;
}
function parseXmlItems(t) {
  const items = [];
  for (const m of t.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const o = {}; for (const f of m[1].matchAll(/<([A-Za-z0-9_]+)>([\s\S]*?)<\/\1>/g)) o[f[1]] = f[2].replace(/<!\[CDATA\[|\]\]>/g, '').trim();
    items.push(o);
  }
  const total = +(t.match(/<totalCount>(\d+)<\/totalCount>/)?.[1] ?? items.length);
  const rc = t.match(/<resultCode>([^<]*)<\/resultCode>/)?.[1];
  if (rc && !['00', '0', '000'].includes(rc.trim())) throw new ApiError('API 오류 ' + rc + ': ' + (t.match(/<resultMsg>([^<]*)</)?.[1] || ''));
  if (!/<body>|<items/.test(t)) throw new ApiError('NO_SERVICE');
  return { total, items };
}
function parse(t) {
  const e = apiErr(t); if (e) throw e;
  const s = t.trim();
  if (!s.startsWith('{')) return parseXmlItems(s);
  const d = JSON.parse(s);
  const body = d.body || d.response?.body; const hdr = d.header || d.response?.header || {};
  if (!body || typeof body !== 'object') throw new ApiError('NO_SERVICE');
  if (hdr.resultCode && !['00', '0', '000'].includes(String(hdr.resultCode))) throw new ApiError('API 오류 ' + hdr.resultCode + ': ' + (hdr.resultMsg || ''));
  let it = body.items || []; if (!Array.isArray(it)) it = it.item || []; if (!Array.isArray(it)) it = [it];
  return { total: +body.totalCount || it.length, items: it.map((x) => (x && x.item && typeof x.item === 'object' ? x.item : x)) };
}

let calls = 0;
async function call(url, params) {
  const qs = Object.entries(params).map(([k, v]) => k + '=' + encodeURIComponent(v)).join('&');
  let last;
  for (let t = 0; t < 5; t++) {
    try {
      const ac = new AbortController(); const tm = setTimeout(() => ac.abort(), 25e3);
      let r, text;
      try { r = await fetch(url + '?' + qs, { signal: ac.signal }); text = await r.text(); } finally { clearTimeout(tm); }
      calls++;
      try { return parse(text); } catch (e) { if (!e.fatal && !['NO_SERVICE', 'MAXROWS', 'BUSY'].includes(e.message)) e.message += ' | 응답: ' + text.replace(/\s+/g, ' ').slice(0, 200); else e.raw = text.replace(/\s+/g, ' ').slice(0, 200); throw e; }
    } catch (e) {
      last = e; if (e.fatal || e.message === 'NO_SERVICE' || e.message === 'MAXROWS') throw e;
      if (t === 0 && e.message !== 'BUSY') log('    재시도:', e.message.slice(0, 160));
      await sleep([500, 1500, 3000, 6000, 10000][t]);
    }
  }
  throw last;
}
async function discover(base, ops, probes, needRows) {
  if (!Array.isArray(probes)) probes = [probes];
  for (const op of ops) for (const probe of probes) {
    try { const r = await call(base + op, probe); if (!needRows || r.total > 0 || r.items.length) { log('  주소:', base + op, '· 방식:', Object.keys(probe).join(',')); return { url: base + op, probe }; } log(`    ${op}: 결과 0건`); }
    catch (e) { if (e.fatal) throw e; log(`    ${op} 실패: ${e.message}${e.raw ? ' | 응답: ' + e.raw : ''}`); }
  }
  throw new Error('API 주소를 찾지 못했습니다: ' + base);
}
// 한 조건으로 전부 받기. 서버가 허용하는 페이지 크기를 알아서 맞춥니다.
const MAXSIZE = {};
async function pullAll(api, keyName, filter, label, conc = 6, cap = Infinity) {
  const { url, extra } = api;
  let want = MAXSIZE[url] || 1000, first;
  for (;;) {
    try { first = await call(url, { [keyName]: KEY, pageNo: 1, numOfRows: want, ...extra, ...filter }); break; }
    catch (e) { if (e.message === 'MAXROWS' && e.max && e.max < want) { want = MAXSIZE[url] = e.max; log(`  한 번에 최대 ${want}건으로 받습니다`); continue; } throw e; }
  }
  const size = first.items.length >= Math.min(want, first.total) ? want : Math.max(first.items.length, 1);
  const pages = Math.min(Math.ceil(first.total / size), Math.ceil(cap / size));
  const out = [...first.items]; let done = 1;
  if (pages > 1) {
    const rest = await pmap([...Array(pages - 1).keys()].map((i) => i + 2), conc, async (pg) => {
      if (timeLeft() < 10 * 60e3) return [];
      const r = await call(url, { [keyName]: KEY, pageNo: pg, numOfRows: size, ...extra, ...filter });
      if (++done % 50 === 0) log(`  ${label}: ${done}/${pages} 페이지`);
      return r.items;
    });
    rest.forEach((x) => out.push(...x));
  }
  return { total: first.total, items: out };
}

const pk = (o, names) => { for (const n of names) for (const k in o) if (k.toUpperCase() === n) { const v = o[k]; if (v != null && String(v).trim() !== '') return String(v).trim(); } return ''; };
const valOf = (o, re) => { const k = Object.keys(o).find((k) => re.test(k)); return k ? String(o[k] ?? '').trim() : ''; };

// ---------- 1. 식약처 의료기기 품목허가 (전 품목) ----------
async function syncCatalog() {
  const base = API_BASE + '/1471000/MdlpPrdlstPrmisnInfoService06/';
  const d = await discover(base,
    ['getMdlpPrdlstPrmisnList05', 'getMdlpPrdlstPrmisnList06', 'getMdlpPrdlstPrmisnList04', 'getMdlpPrdlstPrmisnList03', 'getMdlpPrdlstPrmisnList02', 'getMdlpPrdlstPrmisnList01', 'getMdlpPrdlstPrmisnList', 'getMdlpPrdlstPrmisnInq06'],
    { serviceKey: KEY, pageNo: 1, numOfRows: 1, type: 'json', prduct: '수액' }, true);
  const api = { url: d.url, extra: { type: 'json' } };
  let { total, items } = await pullAll(api, 'serviceKey', {}, '식약처 품목');
  if (total < 1000) { // 조건 없이 안 되면 허가 연도별로
    log('  조건 없는 전체 조회가 안 되어 허가 연도별로 받습니다');
    items = []; total = 0;
    for (let y = new Date().getFullYear(); y >= 1950 && timeLeft() > 20 * 60e3; y--) {
      const r = await pullAll(api, 'serviceKey', { prmisnDt: String(y) }, y + '년'); total += r.total; items.push(...r.items);
    }
  }
  const seen = new Set(); const rows = []; let gone = 0;
  for (const x of items) {
    const maker = pk(x, ['ENTRPS', 'ENTP_NAME']), name = pk(x, ['PRDUCT', 'PRDLST_NM']), code = pk(x, ['PRDUCT_PRMISN_NO', 'MEDDEV_ITEM_NO']);
    if (!maker || !name) continue;
    if (pk(x, ['RTRCN_DSCTN_DT', 'RTRCN_DSCTN_DIVS_CD'])) { gone++; continue; }
    const k = permitKey(code) + '|' + norm(maker) + '|' + norm(name); if (seen.has(k)) continue; seen.add(k);
    rows.push([maker, name, code, pk(x, ['MANUF_NM', 'MNFT_CLNT_NM'])]);
  }
  if (rows.length < 1000) throw new Error(`유효 품목이 ${rows.length}개뿐입니다. 응답 예: ${JSON.stringify(items[0] || {}).slice(0, 300)}`);
  log(`  식약처: 받은 ${items.length} · 유효 ${rows.length} · 취소·취하 ${gone}`);
  return { at: new Date().toISOString(), cols: ['maker', 'name', 'code', 'manuf'], rows };
}

// ---------- 2. 심평원 치료재료 급여·비급여 목록 (전체) ----------
function mapHira(it) {
  const g = (k) => String(it[k] ?? '').trim();
  const priceRaw = g('mxUnprc') || (() => { const k = Object.keys(it).find((k) => /amt|prc|pric|uplmt|upr/i.test(k) && /\d/.test(it[k])); return k ? String(it[k]) : ''; })();
  const price = +String(priceRaw).replace(/[^\d.]/g, '') || 0;
  let gb = g('payTpNm');
  if (!gb) { gb = Object.values(it).map(String).find((v) => /^(급여|비급여|선별|삭제|급여중지|행위료|등재)/.test(v.trim())) || (price > 0 ? '급여' : ''); }
  const code = (g('mcatCd') || valOf(it, /^mcat|mtrl.*cd/i)).toUpperCase();
  const comp = g('mnfEntpNm') || g('impEntpNm') || valOf(it, /mnf|imp|entp|cmpn|bsn/i);
  return [code, g('itmNm') || valOf(it, /itm.*nm|item.*nm|prd.*nm/i), comp, gb, price, g('mdivCd') || valOf(it, /mdiv|mid.*cd|mcls/i), g('nomNm') || valOf(it, /stnd|spec|std|gyu/i), g('unit'), '', '', g('mdivCdNm'), g('ldivCdNm'), g('impEntpNm')];
}
async function syncHira(udi, prev) {
  const base = API_BASE + '/B551182/mcatInfoService1.2/';
  const d = await discover(base, ['getPaymentNonPaymentList1.2', 'getPaymentNonPaymentList'], [
    { ServiceKey: KEY, pageNo: 1, numOfRows: 1 },
    { serviceKey: KEY, pageNo: 1, numOfRows: 1 },
    { ServiceKey: KEY, pageNo: 1, numOfRows: 1, mcatCd: 'K3100105' },
    { ServiceKey: KEY, pageNo: 1, numOfRows: 1, _type: 'json' }], false);
  const keyName = 'serviceKey' in d.probe ? 'serviceKey' : 'ServiceKey';
  const api = { url: d.url, extra: d.probe._type ? { _type: 'json' } : {} };
  const map = new Map();
  const today = new Date().toISOString().slice(0, 10);
  const put = (it) => { const r = mapHira(it); if (r[0]) { r[8] = today; map.set(r[0], r); } };
  // 이전에 받아 둔 결과를 먼저 채워 둡니다 (이번에 다시 받으면 덮어씀)
  const prevRows = prev?.rows || [];
  for (const r of prevRows) map.set(r[0], r);
  const before = new Set(prevRows.map((r) => r[0]));

  // (1) 조건 없이 전체
  let r = await pullAll(api, keyName, {}, '심평원 전체', 4);
  if (r.total > 1000) { r.items.forEach(put); log(`  심평원: 전체 조회로 ${map.size}개`); return done(); }

  // UDI에서 나온 급여코드 목록
  const codes = [...new Set(Object.values(udi?.map || {}).flat().map((x) => x[1]).filter(Boolean))].sort();
  log(`  UDI 급여코드 ${codes.length}개를 기준으로 받습니다`);
  if (!codes.length) throw new Error('UDI 급여코드가 없어 심평원 조회를 할 수 없습니다');

  // 견본 하나로 응답 모양 확인
  const sample = await call(api.url, { [keyName]: KEY, pageNo: 1, numOfRows: 5, ...api.extra, mcatCd: codes[0] });
  if (sample.items[0]) log('  심평원 항목 예:', JSON.stringify(sample.items[0]).slice(0, 400));

  // (2) 코드 앞자리로 묶어 받기가 되는지 시험
  const pre = codes[0].slice(0, 3);
  try {
    const t = await call(api.url, { [keyName]: KEY, pageNo: 1, numOfRows: 50, ...api.extra, mcatCd: pre });
    const ok = t.total > 1 && t.items.length > 1 && t.items.every((it) => mapHira(it)[0].startsWith(pre));
    if (ok) {
      const prefixes = [...new Set(codes.map((c) => c.slice(0, 3)))];
      log(`  코드 앞자리 검색이 됩니다 → ${prefixes.length}개 묶음으로 받습니다`);
      await pmap(prefixes, 3, async (p) => { if (timeLeft() < 8 * 60e3) return; try { (await pullAll(api, keyName, { mcatCd: p }, p, 2)).items.forEach(put); } catch (e) { if (e.fatal) throw e; log(`    ${p} 실패: ${e.message}`); } });
      return done();
    }
    log(`  앞자리 검색은 안 됩니다 (${pre}: ${t.total}건)`);
  } catch (e) { if (e.fatal) throw e; log('  앞자리 검색 시험 실패:', e.message); }

  // (3) 분류(대분류·중분류)로 묶어 받기가 되는지 시험
  const s0 = sample.items[0] || {};
  const groupKeys = ['ldivCd', 'mdivCd', 'ldgrpCd'].filter((k) => s0[k]);
  for (const gk of groupKeys) {
    try {
      const t = await call(api.url, { [keyName]: KEY, pageNo: 1, numOfRows: 50, ...api.extra, [gk]: s0[gk] });
      const ok = t.total > 1 && t.items.length > 1 && t.items.every((it) => String(it[gk]) === String(s0[gk]));
      log(`  ${gk}=${s0[gk]} 묶음 검색: ${ok ? '됩니다' : '안 됩니다'} (${t.total}건)`);
      if (!ok) continue;
      // 아직 모르는 코드 하나를 찾아 그 분류를 알아낸 뒤, 그 분류 전체를 받기
      const seenGroups = new Set(); let calls0 = 0;
      const isNew = (c) => map.get(c)?.[8] === today;
      for (const c of codes) {
        if (isNew(c)) continue;
        if (timeLeft() < 10 * 60e3 || calls0 > 9000) break;
        try {
          const one = await call(api.url, { [keyName]: KEY, pageNo: 1, numOfRows: 10, ...api.extra, mcatCd: c }); calls0++;
          const it = one.items.find((x) => mapHira(x)[0] === c) || one.items[0];
          if (!it) { map.set(c, [c, '', '', '', 0, '', '', '', today, 'none', '', '', '']); continue; }
          put(it);
          const gv = String(it[gk] ?? ''); if (!gv || seenGroups.has(gv)) continue; seenGroups.add(gv);
          const r2 = await pullAll(api, keyName, { [gk]: gv }, gk + '=' + gv, 1); calls0 += Math.ceil(r2.total / 100) || 1;
          r2.items.forEach(put);
          if (seenGroups.size % 20 === 0) log(`    묶음 ${seenGroups.size}개 · 확인된 코드 ${codes.filter(isNew).length}/${codes.length} · 호출 ${calls0}`);
        } catch (e) { if (e.fatal) throw e; }
      }
      const fresh = () => codes.filter((c) => !isNew(c));
      log(`  묶음 조회 끝: 묶음 ${seenGroups.size}개, 남은 코드 ${fresh().length}개`);
      return done();
    } catch (e) { if (e.fatal) throw e; log(`  ${gk} 묶음 검색 실패:`, e.message); }
  }

  // (4) 코드별 조회: 처음 보는 코드 → 오래된 코드 순, 한 번에 최대 HIRA_MAX_CALLS개
  const MAX = +(process.env.HIRA_MAX_CALLS || 8000);
  const age = (c) => (map.get(c)?.[8] || '0000');
  const order = [...codes.filter((c) => !before.has(c)), ...codes.filter((c) => before.has(c)).sort((a, b) => age(a).localeCompare(age(b)))].slice(0, MAX);
  log(`  코드별 조회 ${order.length}개 (새 코드 ${codes.filter((c) => !before.has(c)).length}개)`);
  let n = 0, miss = 0;
  await pmap(order, 2, async (c) => {
    if (timeLeft() < 8 * 60e3) return;
    try {
      const t = await call(api.url, { [keyName]: KEY, pageNo: 1, numOfRows: 10, ...api.extra, mcatCd: c });
      const it = t.items.find((x) => mapHira(x)[0] === c) || t.items[0];
      if (it) put(it); else { miss++; map.set(c, [c, '', '', '', 0, '', '', '', today, 'none', '', '', '']); }
    } catch (e) { if (e.fatal) throw e; }
    if (++n % 500 === 0) log(`    ${n}/${order.length}`);
  });
  log(`  코드별 조회 끝: ${n}개 (심평원 목록에 없음 ${miss}개)`);
  return done();

  function done() {
    const rows = [...map.values()];
    if (rows.filter((x) => x[3]).length < 50) throw new Error(`심평원 치료재료가 ${rows.length}건뿐입니다`);
    log(`  심평원: ${rows.length}개 코드 보유 (UDI 코드 중 ${codes0().filter((c) => map.has(c)).length}/${codes0().length})`);
    return { at: new Date().toISOString(), cols: ['code', 'name', 'comp', 'gubun', 'price', 'mdiv', 'spec', 'unit', 'checked', 'flag', 'mdivNm', 'ldivNm', 'imp'], rows, total: codes0().length };
  }
  function codes0() { return [...new Set(Object.values(udi?.map || {}).flat().map((x) => x[1]).filter(Boolean))]; }
}

// ---------- 3. 식약처 UDI/EDI (허가번호 → 급여코드) ----------
const U = { permit: /MDEQ_PRDLST_SN|PRMISN_NO|PRMSN_NO|ITEM_NO|PRDLST_PRMISN|PERMIT/i, model: /UDI_MODL_NM|MODL|MDL|MODEL|TYPE_NAME/i, edi: /CARE_SAL_CD|EDI|MCAT|HIRA|INSRN?C?_CD|RCPT_CD|PAY_CD|MDCARE_CD/i };
const ediOf = (x) => { const v = pk(x, ['CARE_SAL_CD_INPT_VAL']); if (v) return v.toUpperCase(); const k = Object.keys(x).find((k) => U.edi.test(k) && !/YN$/i.test(k)); return k ? String(x[k] ?? '').trim().toUpperCase() : ''; };
async function syncUdi(catalog) {
  const base = API_BASE + '/1471000/MdvUdiInfoService/';
  const d = await discover(base,
    ['getMdvUdiInfo', 'getMdvUdiInfoInq', 'getMdvUdiInfoList', 'getMdvUdiInfoInq01', 'getMdvUdiInfoList01', 'getMdvUdiEdiInfoInq', 'getMdvUdiEdiInfoList', 'getMdvUdiInfoInq02', 'getMdvUdiInfoList02'],
    { serviceKey: KEY, pageNo: 1, numOfRows: 1, type: 'json', PRDLST_NM: '수액세트' }, true);
  const api = { url: d.url, extra: { type: 'json' } };
  const map = {}; let n = 0, withEdi = 0;
  const add = (x) => {
    n++; const edi = ediOf(x); if (!edi || edi === 'N' || edi === 'Y') return;
    const p = permitKey(pk(x, ['MDEQ_PRDLST_SN']) || valOf(x, U.permit)); if (!p) return; withEdi++;
    const arr = map[p] || (map[p] = []); const model = pk(x, ['UDI_MODL_NM_SN', 'PRDT_NM_CONT']) || valOf(x, U.model);
    if (arr.length < 60 && !arr.some((a) => a[1] === edi && a[0] === model)) arr.push([model, edi]);
  };
  let r = await pullAll(api, 'serviceKey', {}, 'UDI/EDI', 8);
  if (r.items[0]) log('  UDI 항목 예:', JSON.stringify(r.items[0]).slice(0, 400));
  if (r.total > 1000) r.items.forEach(add);
  else { // 전체 조회가 안 되면 식약처 품목명별로
    log('  UDI 전체 조회가 안 되어 품목명별로 받습니다');
    const names = [...new Set(catalog.rows.map((x) => x[1]))];
    await pmap(names, 4, async (nm) => { if (timeLeft() < 15 * 60e3) return; try { (await pullAll(api, 'serviceKey', { PRDLST_NM: nm }, nm, 2, 20000)).items.forEach(add); } catch (e) { if (e.fatal) throw e; } });
  }
  log(`  UDI/EDI: 받은 ${n} · 급여코드 있는 ${withEdi} · 허가번호 ${Object.keys(map).length}개`);
  if (Object.keys(map).length < 50) throw new Error('UDI/EDI 급여코드 연결이 너무 적습니다');
  return { at: new Date().toISOString(), map };
}

// ---------- 실행 ----------
async function previous(name) {
  if (!SITE) return null;
  try { const r = await fetch(`${SITE}/data/${name}.json`, { cache: 'no-store' }); if (r.ok) return await r.json(); } catch {}
  return null;
}
async function step(name, fn) {
  if (!REUSE_ONLY && KEY) {
    try { log(`▶ ${name} 받는 중`); const d = await fn(); log(`✔ ${name} 완료`); return { d, fresh: true }; }
    catch (e) { log(`✖ ${name} 실패: ${e.message}`); if (/호출 횟수|인증키|활용신청|기간/.test(e.message)) process.exitCode = 0; }
  }
  const p = await previous(name); if (p) log(`↺ ${name}: 이전 데이터를 그대로 씁니다 (${p.at})`);
  return { d: p, fresh: false };
}
(async () => {
  if (!KEY && !REUSE_ONLY) log('⚠ DATA_GO_KR_KEY가 없어 이전 데이터만 씁니다');
  await mkdir(OUT, { recursive: true });
  const cat = await step('catalog', syncCatalog);
  const udi = await step('udi', () => syncUdi(cat.d || { rows: [] }));
  const prevHira = await previous('hira');
  const hira = await step('hira', () => syncHira(udi.d, prevHira));
  const meta = { at: new Date().toISOString(), calls, files: {} };
  for (const [name, x] of Object.entries({ catalog: cat, hira, udi })) {
    if (!x.d) { meta.files[name] = null; continue; }
    await writeFile(new URL(name + '.json', OUT), JSON.stringify(x.d));
    meta.files[name] = { at: x.d.at, fresh: x.fresh, count: x.d.rows ? x.d.rows.length : Object.keys(x.d.map || {}).length };
  }
  await writeFile(new URL('meta.json', OUT), JSON.stringify(meta));
  log('완료:', JSON.stringify(meta.files), `API 호출 ${calls}회, ${Math.round((Date.now() - START) / 60e3)}분`);
  if (!cat.d) { console.error('품목 데이터가 없어 배포를 멈춥니다.'); process.exit(1); }
  process.exit(0); // 남은 연결이 있어도 바로 끝내기
})().catch((e) => { console.error(e); process.exit(1); });
