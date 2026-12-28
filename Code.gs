// ตรวจ SN ของคืน + อนุมัติคืน
// - ค้นบิล: ดึงรายการ + SN + ราคาที่ขาย จากใบเสร็จ stock ขาว
// - อนุมัติคืน (PIN หัวหน้า): ทำบิลคืนใน stock ขาวทันที (เงินเชื่อ, ใส่ SN ในแถวคืน) แล้วลงคิว ZP ใน Google Sheet
// - คิว ZP: ทุกวัน 18:00 ทำรายการสถานะ "รอ" ที่อนุมัติมาแล้ว >= 3 ชม. (ยกเลิกแถวขาย ZP + ขายใหม่จำนวนที่เหลือ)
// Script properties: POS_USER, POS_PASS, PIN, SUP_PIN, ZP_USER, ZP_PASS (SHEET_ID สร้างเองตอน setup)
// ครั้งแรก: รันฟังก์ชัน setup() 1 ครั้ง (สร้างชีต + ตั้งเวลา 18:00)

const BASE = 'https://stock.asmth.co.th/index.php';
const ZP = 'https://cs.ph-easy2023.com';
const ZP_CUSTOMER = '3';
const ZP_DELAY_HOURS = 3;
const ZP_REASON = 'ลูกค้าคืนสินค้าและร้านรับคืนแล้ว';
const PAY_TYPE = 'เงินเชื่อ';
const Q = 'คิวคืน ZP', SUM = 'สรุปวันนี้';
const HEAD = ['เวลาอนุมัติ', 'บิลขาย', 'บิลคืน', 'SN', 'สินค้า', 'รหัส ZP', 'ราคาคืน', 'สาขา', 'ผู้อนุมัติ', 'สถานะ', 'ZP รายการเดิม', 'ZP ผล', 'เวลาทำ ZP'];
const C = {}; HEAD.forEach((h, i) => C[h] = i + 1);

function props() { return PropertiesService.getScriptProperties(); }

function doPost(e) {
  let p = {};
  try { p = JSON.parse(e.postData.contents); } catch (err) {}
  try {
    if (!p.pin || p.pin !== props().getProperty('PIN')) return out({ ok: false, error: 'PIN ไม่ถูกต้อง' });
    if (p.action === 'approve') return out(approve(p));
    if (/^tf/.test(p.action || '')) return out(tfApi(p)); // PhTransfer.gs
    return out(lookup(p.bill));
  } catch (err) {
    return out({ ok: false, error: String(err && err.message || err) });
  }
}

function doGet() { return out({ ok: false, error: 'ใช้ผ่านหน้าเว็บตรวจ SN เท่านั้น' }); }
function out(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }

// ---------- ค้นบิล ----------
function lookup(bill) {
  const id = String(bill || '').replace(/\D/g, '');
  if (!id) return { ok: false, error: 'กรอกเลขบิล เช่น S254' };
  const b = parse(pos('get', '/sales/receipt/' + id), id);
  if (!b.ok) return b;
  const done = returnedSNs(b.no);
  b.items.forEach(it => { if (done[it.sn]) it.returned = done[it.sn]; });
  return b;
}

// ---------- อนุมัติคืน ----------
function approve(p) {
  if (!p.sup || p.sup !== props().getProperty('SUP_PIN')) return { ok: false, error: 'PIN หัวหน้าไม่ถูกต้อง' };
  const sns = [...new Set((p.sns || []).map(s => String(s).trim()).filter(Boolean))];
  if (!sns.length) return { ok: false, error: 'ยังไม่มี SN ที่จะคืน' };
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) return { ok: false, error: 'มีคนกำลังอนุมัติคืนอยู่ ลองใหม่อีกครั้ง' };
  try {
    const b = lookup(p.bill);
    if (!b.ok) return b;
    const bySn = {}; b.items.forEach(it => bySn[it.sn] = it);
    const bad = sns.filter(s => !bySn[s]);
    if (bad.length) return { ok: false, error: 'SN ไม่อยู่ในบิล ' + b.no + ': ' + bad.join(', ') };
    const again = sns.filter(s => bySn[s].returned);
    if (again.length) return { ok: false, error: 'รับคืนไปแล้ว: ' + again.map(s => s + ' (' + bySn[s].returned + ')').join(', ') };
    const lines = sns.map(s => bySn[s]);
    const noPrice = lines.filter(it => !(it.price > 0));
    if (noPrice.length) return { ok: false, error: 'อ่านราคาขายไม่ได้: ' + noPrice.map(i => i.sn).join(', ') };
    // เช็คชีตคิวก่อนออกบิล: ถ้าเปิดไม่ได้ให้หยุดตรงนี้ ไม่งั้นบิลคืนออกแล้วแต่หน้าเว็บขึ้นผิดพลาด คนจะกดซ้ำ
    if (!book().getSheetByName(Q)) return { ok: false, error: 'ชีตคิวคืน ZP ยังไม่พร้อม ยังไม่ได้สร้างบิล แจ้งเบส' };
    const custId = findCustomer(b.cust);
    const ret = posReturn(b, lines, custId);
    // บิลคืนออกแล้ว: ถ้าลงคิวไม่ได้ต้องบอกว่าคืนสำเร็จพร้อมคำเตือน ห้ามตอบว่าผิดพลาด
    let warn = '';
    try { queueZp(b, lines, ret.no, p.by || ''); } catch (e) { warn = 'บิลคืนออกแล้ว แต่ลงคิว ZP ไม่ได้ แจ้งเบส ห้ามกดซ้ำ (' + e.message + ')'; }
    return { ok: true, warn: warn, returnNo: ret.no, returnId: ret.id, total: ret.total, count: lines.length };
  } finally {
    lock.releaseLock();
  }
}

function findCustomer(name) {
  const j = JSON.parse(pos('get', '/sales/customer_search?term=' + encodeURIComponent(name), null, true));
  const hit = j.filter(c => String(c.label).replace(/\s*\(\d+\)\s*$/, '').trim() === name);
  if (hit.length !== 1) throw new Error('หาลูกค้า "' + name + '" ไม่เจอหรือเจอหลายราย');
  return String(hit[0].value);
}

function findItem(name) {
  const j = JSON.parse(pos('get', '/sales/item_search?term=' + encodeURIComponent(name), null, true));
  const hit = j.filter(x => String(x.label).indexOf(name + ' (') === 0);
  if (hit.length !== 1) throw new Error('หาสินค้า "' + name + '" ไม่เจอหรือเจอหลายตัว');
  return String(hit[0].value);
}

function cartLines(html) {
  return (html.match(/id="quantity_(\d+)"/g) || []).map(x => +x.replace(/\D/g, ''));
}

function posReturn(b, lines, custId) {
  pos('post', '/sales/cancel_sale', {}, true);                 // ล้างตะกร้าค้างของ sn-check (ตะกร้าแยกตามบัญชี)
  pos('post', '/sales/change_mode', { mode: 'return' }, true);
  pos('post', '/sales/select_customer', { customer: custId }, true);
  let total = 0;
  lines.forEach(it => {
    const itemId = findItem(it.name);
    const before = cartLines(pos('get', '/sales/reload', null, true));
    const after = cartLines(pos('post', '/sales/add', { item: itemId }, true));
    const line = after.filter(n => before.indexOf(n) < 0)[0];
    if (line === undefined) { abort(); throw new Error('เพิ่ม ' + it.sn + ' ลงบิลคืนไม่สำเร็จ ยังไม่ได้สร้างบิล'); }
    pos('post', '/sales/edit_item/' + line, { name: 'price', value: String(it.price), pk: String(line) }, true);
    pos('post', '/sales/edit_item/' + line, { name: 'serialnumber', value: it.sn, pk: String(line) }, true);
    total += it.price;
  });
  // ตรวจตะกร้าก่อนจบ: จำนวนแถว, ทุกแถว -1, SN ครบ
  const cart = pos('get', '/sales/reload', null, true);
  const qty = (cart.match(/id="quantity_\d+"[^>]*>\s*-?\d+/g) || []).map(x => +x.replace(/[\s\S]*>\s*/, ''));
  if (qty.length !== lines.length || qty.some(q => q !== -1)) { abort(); throw new Error('ตะกร้าคืนไม่ถูกต้อง (จำนวนแถว/จำนวน) ยังไม่ได้สร้างบิล'); }
  const missing = lines.filter(it => cart.indexOf('>' + it.sn + '<') < 0);
  if (missing.length) { abort(); throw new Error('ใส่ SN ในบิลคืนไม่ติด: ' + missing.map(i => i.sn).join(', ') + ' ยังไม่ได้สร้างบิล'); }
  pos('post', '/sales/set_comment', { comment: 'คืนจาก ' + b.no + ' · SN ' + lines.map(i => i.sn).join(', ') }, true);
  const tender = ((cart.match(/<input[^>]*name="amount_tendered"[^>]*>/) || [''])[0].match(/value="(-?[\d.,]+)"/) || [])[1] || String(-total);
  pos('post', '/sales/add_payment', { payment_type: PAY_TYPE, amount_tendered: tender.replace(/,/g, '') }, true);
  const done = pos('post', '/sales/complete', {}, false, true); // start_cc_processing ไม่จบบิล (28/12/2026)
  const m = done.url.match(/receipt\/(\d+)/) || done.html.match(/เลขที่\s*:?\s*(?:<[^>]+>\s*)*[sS]\s*(\d+)/);
  if (!m) throw new Error('กดจบบิลคืนแล้วแต่อ่านเลขบิลไม่ได้ ตรวจใน POS ก่อนกดซ้ำ');
  const id = m[1];
  const chk = parse(pos('get', '/sales/receipt/' + id), id);
  if (!chk.ok || chk.cust !== b.cust) throw new Error('บิลคืน S' + id + ' ข้อมูลไม่ตรง ตรวจใน POS');
  pos('post', '/sales/change_mode', { mode: 'sale' }, true);
  return { id: id, no: chk.no, total: -total };
}
function abort() {
  pos('post', '/sales/cancel_sale', {}, true);
  pos('post', '/sales/change_mode', { mode: 'sale' }, true);
}

// ---------- stock ขาว HTTP ----------
function jarStr(jar) { return Object.keys(jar).map(k => k + '=' + jar[k]).join('; '); }
function eatCookies(resp, jar) {
  const h = resp.getAllHeaders()['Set-Cookie'];
  [].concat(h || []).forEach(c => { const kv = c.split(';')[0]; const i = kv.indexOf('='); jar[kv.slice(0, i)] = kv.slice(i + 1); });
}
function posLogin() {
  const jar = {};
  eatCookies(UrlFetchApp.fetch(BASE + '/login', { followRedirects: false, muteHttpExceptions: true }), jar);
  const r = UrlFetchApp.fetch(BASE + '/login?continue=', {
    method: 'post', followRedirects: false, muteHttpExceptions: true, headers: { Cookie: jarStr(jar) },
    payload: { username: props().getProperty('POS_USER'), password: props().getProperty('POS_PASS') }
  });
  eatCookies(r, jar);
  CacheService.getScriptCache().put('ck', JSON.stringify(jar), 3600);
  return jar;
}
function loc(r) { return [].concat(r.getAllHeaders()['Location'] || [])[0] || ''; }
// method get/post · ajax = ส่ง X-Requested-With · follow = ตามรีไดเรกต์เอง (เก็บ cookie) แล้วคืน {html,url}
function pos(method, path, data, ajax, follow) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const c = attempt ? null : CacheService.getScriptCache().get('ck');
    let jar = null;
    try { jar = c ? JSON.parse(c) : null; } catch (e) {}
    if (!jar) jar = posLogin();
    let url = BASE + path, hops = 0;
    const opt = { method: method, followRedirects: false, muteHttpExceptions: true, headers: { Cookie: jarStr(jar) } };
    if (ajax) opt.headers['X-Requested-With'] = 'XMLHttpRequest';
    if (method === 'post') opt.payload = data || {};
    let r = UrlFetchApp.fetch(url, opt);
    eatCookies(r, jar);
    let toLogin = /login/.test(loc(r));
    while (follow && !toLogin && [301, 302, 303].indexOf(r.getResponseCode()) > -1 && hops++ < 5) {
      const l = loc(r);
      url = /^http/.test(l) ? l : 'https://stock.asmth.co.th' + (l[0] === '/' ? '' : '/') + l;
      r = UrlFetchApp.fetch(url, { method: 'get', followRedirects: false, muteHttpExceptions: true, headers: { Cookie: jarStr(jar) } });
      eatCookies(r, jar);
      toLogin = /login/.test(loc(r));
    }
    CacheService.getScriptCache().put('ck', JSON.stringify(jar), 3600);
    const html = r.getContentText();
    if (toLogin || /name="password"/.test(html) && /name="username"/.test(html)) {
      if (attempt) throw new Error('login stock ขาวไม่สำเร็จ ตรวจ POS_USER/POS_PASS');
      continue;
    }
    if (r.getResponseCode() >= 400) throw new Error('stock ขาวตอบ ' + r.getResponseCode() + ' ที่ ' + path.split('?')[0]);
    return follow ? { html: html, url: url } : html;
  }
}

// ---------- อ่านใบเสร็จ ----------
function parse(html, id) {
  const text = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, '')
    .replace(/<br\s*\/?>|<\/(div|p|td|th|tr|li|h\d)>/gi, '\n').replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#039;|&#39;/g, "'").replace(/&quot;/g, '"');
  const L = text.split('\n').map(s => s.trim()).filter(Boolean);
  let no = '', cust = '', date = '', count = null;
  const items = [];
  let inItems = false;
  const isNum = x => /^-?[\d,]+(\.\d+)?$/.test(x);
  const num = s => +String(s || '').replace(/,/g, '');
  L.forEach((l, i) => {
    let m;
    if (l === 'ชื่อสินค้า') inItems = true;
    if (/^ยอดรวม/.test(l)) inItems = false;
    if (!no && (m = l.match(/เลขที่\s*:?\s*([A-Za-z]*\s*\d+)/))) no = m[1].replace(/\s+/g, '').toUpperCase();
    if (!cust && (m = l.match(/ลูกค้า\s*:\s*(.+)/))) cust = m[1].trim();
    if (!date && /^\d{2}-\d{2}-\d{4} \d{2}:\d{2}$/.test(l)) date = l;
    if (/^จำนวนสินค้า/.test(l) && /^-?\d+$/.test(L[i + 1] || '')) count = +L[i + 1];
    const prev = L[i - 1] || '';
    if (inItems && /^[A-Za-z0-9]{3,30}$/.test(l) && (/[A-Za-z]/.test(l) || l.length >= 4) && /[\u0E00-\u0E7F(]/.test(prev) && !/^(จำนวน|รวม|ยอด|เงิน)/.test(prev)) {
      const zp = (prev.match(/ฝากขาย ZP รหัส\s*(\S+)/) || [])[1] || '';
      const name = /^ฝากขาย/.test(prev) && L[i - 2] ? L[i - 2] : prev;
      // หลัง SN: [ราคาป้าย] ราคาขาย จำนวน รวม → ราคาขาย = รวม / จำนวน
      const n = [];
      for (let k = i + 1; k < L.length && isNum(L[k]) && n.length < 4; k++) n.push(num(L[k]));
      const price = n.length >= 3 ? n[n.length - 1] / (n[n.length - 2] || 1) : n[0];
      items.push({ sn: l, name: name, zp: zp, price: price });
    }
  });
  if (!no || count === null || /01-01-1970/.test(date)) return { ok: false, error: 'ไม่พบบิลเลข ' + id };
  return { ok: true, id: id, no: no, cust: cust, date: date, count: count, items: items };
}

// ---------- Google Sheet ----------
// เลขชีตเก็บสำรองไว้ในโค้ด: เคยหายจาก Script properties ทำให้คิวล้มทุกวัน 21-27/12/2026
const SHEET_FALLBACK = '1_BfTp6LnBFrQhBpPzC1eNccRlNCxvQPwtIMF7x1aJ6g';
function book() { return SpreadsheetApp.openById(props().getProperty('SHEET_ID') || SHEET_FALLBACK); }
function returnedSNs(billNo) {
  const o = {};
  book().getSheetByName(Q).getDataRange().getValues().slice(1).forEach(r => {
    if (r[C['บิลขาย'] - 1] === billNo) o[String(r[C['SN'] - 1])] = r[C['บิลคืน'] - 1];
  });
  return o;
}
function queueZp(b, lines, retNo, by) {
  const sh = book().getSheetByName(Q), now = new Date();
  const rows = lines.map(it => {
    const r = HEAD.map(() => '');
    r[C['เวลาอนุมัติ'] - 1] = now; r[C['บิลขาย'] - 1] = b.no; r[C['บิลคืน'] - 1] = retNo; r[C['SN'] - 1] = it.sn;
    r[C['สินค้า'] - 1] = it.name; r[C['รหัส ZP'] - 1] = it.zp; r[C['ราคาคืน'] - 1] = it.price; r[C['สาขา'] - 1] = b.cust;
    r[C['ผู้อนุมัติ'] - 1] = by; r[C['สถานะ'] - 1] = it.zp ? 'รอ' : 'ไม่ใช่ ZP';
    return r;
  });
  sh.getRange(sh.getLastRow() + 1, 1, rows.length, HEAD.length).setValues(rows);
}

// ---------- คิว ZP (ตั้งเวลา 18:00) ----------
function processZpQueue() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(60000)) return;
  try {
    const sh = book().getSheetByName(Q), v = sh.getDataRange().getValues();
    const cutoff = Date.now() - ZP_DELAY_HOURS * 3600e3;
    const todo = [];
    v.forEach((r, i) => {
      const t = r[C['เวลาอนุมัติ'] - 1];
      const ms = t instanceof Date ? t.getTime() : Date.parse(String(t));
      if (i && r[C['สถานะ'] - 1] === 'รอ' && ms && ms <= cutoff)
        todo.push({ row: i + 1, sn: String(r[C['SN'] - 1]), zp: String(r[C['รหัส ZP'] - 1]) });
    });
    if (todo.length) {
      const z = zpSession();
      const recs = zpRecords(z);
      // จับคู่ SN → แถวขาย ZP (รหัสตรง + SN อยู่ในหมายเหตุ) แล้วรวมตามแถว
      const groups = {};
      todo.forEach(t => {
        const hit = recs.filter(x => x.sku === t.zp && x.segs.some(s => s.sns.indexOf(t.sn) > -1));
        if (hit.length !== 1) return mark(sh, [t], 'ต้องทำมือ', hit.length ? 'เจอหลายแถวใน ZP' : 'ไม่เจอแถวขายใน ZP ที่มี SN นี้ (150 รายการล่าสุด)');
        (groups[hit[0].id] = groups[hit[0].id] || { rec: hit[0], items: [] }).items.push(t);
      });
      Object.keys(groups).forEach(gid => {
        const g = groups[gid], rec = g.rec, ret = g.items.map(t => t.sn);
        const seg = rec.segs.filter(s => s.sns.indexOf(ret[0]) > -1)[0];
        if (ret.some(sn => seg.sns.indexOf(sn) < 0)) return mark(sh, g.items, 'ต้องทำมือ', 'SN อยู่คนละกลุ่มในหมายเหตุ', rec);
        const remain = seg.sns.filter(s => ret.indexOf(s) < 0);
        if (seg.sns.length !== rec.qty) return mark(sh, g.items, 'ต้องทำมือ', 'SN ในหมายเหตุ (' + seg.sns.length + ') ไม่เท่าจำนวนแถว (' + rec.qty + ')', rec);
        try { zpCancel(z, rec); } catch (e) { return mark(sh, g.items, 'ต้องทำมือ', 'ยกเลิกไม่สำเร็จ: ' + e.message, rec); }
        if (!remain.length) return mark(sh, g.items, 'เสร็จ', 'ยกเลิกทั้งแถว ' + rec.qty + ' บาน', rec);
        // กฎเบส 28/12/2026: ขายในเว็บ ZP แยก 1 แถวต่อ 1 บาน จะได้คืนทีละบานได้
        const head = 'ลูกค้าคืน ' + ret.length + ' จาก ' + rec.qty + ' บาน (' + seg.prefix + ': ' + ret.join(',') + ') จึงยกเลิกรายการ ' + rec.dateTh + ' แล้วขายใหม่ 1 บาน SN ' + seg.prefix + ': ';
        const left = remain.slice();
        try {
          while (left.length) { zpSell(z, rec.sku, 1, head + left[0]); left.shift(); }
          const now = zpRecords(z).filter(x => x.sku === rec.sku);
          const bad = remain.filter(sn => { const h = now.filter(x => x.segs.some(s => s.sns.indexOf(sn) > -1)); return h.length !== 1 || h[0].qty !== 1; });
          if (bad.length) return mark(sh, g.items, 'ต้องทำมือ', 'ขายใหม่แล้ว แต่ตรวจแถวไม่ตรง ห้ามขายซ้ำ: ' + bad.join(', '), rec);
          mark(sh, g.items, 'เสร็จ', 'ยกเลิก ' + rec.qty + ' + ขายใหม่ ' + remain.length + ' บาน แยกแถวละ 1 บาน', rec);
        } catch (e) {
          mark(sh, g.items, 'ต้องทำมือ', 'ยกเลิกแล้ว แต่ยังขายใหม่ไม่ครบ เหลือ SN ' + left.join(', ') + ' (เช็คในเว็บก่อนขายซ้ำ): ' + e.message + ' | หมายเหตุที่ต้องใช้: ' + head + 'SN', rec);
        }
      });
    }
    writeSummary();
    if (MANUAL.length) lineAlert('คืนของ ZP: มี ' + MANUAL.length + ' บานที่ต้องทำมือ\n' + MANUAL.join('\n') + '\n\nดูต่อในชีต "' + Q + '"');
  } catch (e) {
    lineAlert('คิวคืน ZP รอบนี้ทำไม่สำเร็จ: ' + e.message + (MANUAL.length ? '\nต้องทำมือ: ' + MANUAL.join('\n') : ''));
    throw e;
  } finally { lock.releaseLock(); }
}

// แจ้งเตือนเข้า LINE ผ่าน OA "ASM Alert" · Script properties: LINE_ALERT_TOKEN, LINE_ALERT_TO (ยังไม่ใส่ = ไม่ส่ง)
// ส่งไม่ได้ต้องไม่ทำให้คิวล้ม
const MANUAL = [];
function lineAlert(text) {
  const token = props().getProperty('LINE_ALERT_TOKEN'), to = props().getProperty('LINE_ALERT_TO');
  if (!token || !to) return false;
  try {
    const r = UrlFetchApp.fetch('https://api.line.me/v2/bot/message/push', { method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      headers: { Authorization: 'Bearer ' + token.trim() }, payload: JSON.stringify({ to: to.trim(), messages: [{ type: 'text', text: String(text).slice(0, 4500) }] }) });
    if (r.getResponseCode() !== 200) Logger.log('ส่ง LINE ไม่สำเร็จ ' + r.getResponseCode());
    return r.getResponseCode() === 200;
  } catch (e) { Logger.log('ส่ง LINE ไม่สำเร็จ'); return false; }
}
function testLineAlert() { Logger.log(lineAlert('ทดสอบแจ้งเตือนจากระบบคืนของ ZP') ? 'ส่งแล้ว' : 'ยังส่งไม่ได้'); }

function mark(sh, items, status, msg, rec) {
  const now = new Date();
  items.forEach(t => {
    if (status === 'ต้องทำมือ') MANUAL.push('• SN ' + t.sn + ': ' + msg);
    sh.getRange(t.row, C['สถานะ']).setValue(status);
    if (rec) sh.getRange(t.row, C['ZP รายการเดิม']).setValue(rec.date + ' ' + rec.sku + ' x' + rec.qty + ' (#' + rec.id + ')');
    sh.getRange(t.row, C['ZP ผล']).setValue(msg);
    sh.getRange(t.row, C['เวลาทำ ZP']).setValue(now);
  });
}

function writeSummary() {
  const v = book().getSheetByName(Q).getDataRange().getValues().slice(1);
  const tz = 'Asia/Bangkok', today = Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd');
  const isToday = d => { if (!(d instanceof Date)) d = d ? new Date(Date.parse(String(d))) : null; return !!d && !isNaN(d) && Utilities.formatDate(d, tz, 'yyyy-MM-dd') === today; };
  const cnt = s => v.filter(r => r[C['สถานะ'] - 1] === s).length;
  const rows = [
    ['สรุป ณ', new Date()],
    ['อนุมัติคืนวันนี้ (บาน)', v.filter(r => isToday(r[C['เวลาอนุมัติ'] - 1])).length],
    ['ZP ทำเสร็จวันนี้ (บาน)', v.filter(r => r[C['สถานะ'] - 1] === 'เสร็จ' && isToday(r[C['เวลาทำ ZP'] - 1])).length],
    ['รอคิว ZP', cnt('รอ')],
    ['ระงับ', cnt('ระงับ')],
    ['ต้องทำมือ', cnt('ต้องทำมือ')]
  ];
  const sh = book().getSheetByName(SUM);
  sh.clear();
  sh.getRange(1, 1, rows.length, 2).setValues(rows);
  const manual = v.filter(r => r[C['สถานะ'] - 1] === 'ต้องทำมือ').map(r => [r[C['SN'] - 1], r[C['บิลขาย'] - 1], r[C['บิลคืน'] - 1], r[C['ZP ผล'] - 1]]);
  if (manual.length) {
    sh.getRange(rows.length + 2, 1, 1, 4).setValues([['SN ต้องทำมือ', 'บิลขาย', 'บิลคืน', 'เหตุผล']]).setFontWeight('bold');
    sh.getRange(rows.length + 3, 1, manual.length, 4).setValues(manual);
  }
}

// ---------- ZP HTTP ----------
function zpSession() {
  const jar = {};
  const r1 = UrlFetchApp.fetch(ZP + '/login', { followRedirects: false, muteHttpExceptions: true });
  eatCookies(r1, jar);
  const f = formFields(r1.getContentText(), /name="username"/);
  f.username = props().getProperty('ZP_USER'); f.password = props().getProperty('ZP_PASS');
  const r2 = UrlFetchApp.fetch(ZP + '/login', { method: 'post', payload: f, followRedirects: false, muteHttpExceptions: true, headers: { Cookie: jarStr(jar) } });
  eatCookies(r2, jar);
  const z = { jar: jar };
  if (/name="password"/.test(zpGet(z, '/?view=sale&customer_id=' + ZP_CUSTOMER))) throw new Error('login ZP ไม่สำเร็จ ตรวจ ZP_USER/ZP_PASS');
  return z;
}
function zpGet(z, path) {
  const r = UrlFetchApp.fetch(ZP + path, { followRedirects: false, muteHttpExceptions: true, headers: { Cookie: jarStr(z.jar) } });
  eatCookies(r, z.jar);
  if ([301, 302, 303].indexOf(r.getResponseCode()) > -1) return 'name="password"';
  return r.getContentText();
}
function zpPost(z, path, data) {
  const r = UrlFetchApp.fetch(ZP + path, { method: 'post', payload: data, followRedirects: false, muteHttpExceptions: true, headers: { Cookie: jarStr(z.jar) } });
  eatCookies(r, z.jar);
  return r;
}
// hidden fields ของฟอร์มแรกที่ตรงเงื่อนไข
function formFields(html, test) {
  const f = (html.match(/<form[\s\S]*?<\/form>/gi) || []).filter(x => test.test(x))[0];
  if (!f) throw new Error('ไม่เจอฟอร์มใน ZP');
  const o = {};
  (f.match(/<input[^>]*type="hidden"[^>]*>/gi) || []).forEach(i => {
    const n = (i.match(/name="([^"]+)"/) || [])[1], v = (i.match(/value="([^"]*)"/) || [, ''])[1];
    if (n) o[n] = v.replace(/&amp;/g, '&');
  });
  return o;
}
function strip(s) { return s.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').trim(); }

function zpRecords(z) {
  const html = zpGet(z, '/records?customer_id=' + ZP_CUSTOMER);
  const recs = [];
  (html.match(/<tr>[\s\S]*?<\/tr>/gi) || []).forEach(tr => {
    const id = (tr.match(/action="\/sale\/(\d+)\/cancel"/) || [])[1];
    if (!id) return;
    const td = tr.match(/<td[^>]*>[\s\S]*?<\/td>/gi) || [];
    const lines = strip(td[0] || '').split('\n').map(s => s.trim()).filter(Boolean);
    const rec = { id: id, date: lines[0] || '', sku: lines[1] || '', note: lines.slice(2).join(' '), qty: +strip(td[1] || '').replace(/[^\d]/g, '') };
    rec.segs = rec.note.split('SN ').pop().split('|')   // SN อยู่หลังคำว่า SN ตัวท้ายเสมอ
      .map(s => s.trim()).filter(s => /^[^:]{1,20}:\s*\S/.test(s)).map(s => {
      const i = s.indexOf(':');
      return { prefix: s.slice(0, i).trim(), sns: s.slice(i + 1).split(/[,\s]+/).filter(Boolean) };
    });
    const d = rec.date.match(/^(\d{4})-(\d{2})-(\d{2})/);
    rec.dateTh = d ? (+d[3]) + '/' + (+d[2]) + '/' + String(+d[1] + 543).slice(2) : rec.date;
    recs.push(rec);
  });
  return recs;
}

function zpCancel(z, rec) {
  const html = zpGet(z, '/records?customer_id=' + ZP_CUSTOMER);
  const f = formFields(html, new RegExp('action="/sale/' + rec.id + '/cancel"'));
  f.reason = ZP_REASON; f.confirm_stock = '1';
  const r = zpPost(z, '/sale/' + rec.id + '/cancel', f);
  if (r.getResponseCode() >= 400) throw new Error('ZP ตอบ ' + r.getResponseCode());
  if (zpGet(z, '/records?customer_id=' + ZP_CUSTOMER).indexOf('action="/sale/' + rec.id + '/cancel"') > -1) throw new Error('แถว #' + rec.id + ' ยังไม่ถูกยกเลิก');
}

function zpSell(z, sku, qty, note) {
  const html = zpGet(z, '/?view=sale&customer_id=' + ZP_CUSTOMER);
  const pj = (html.match(/<script type="application\/json" id="sale-products">([\s\S]*?)<\/script>/) || [])[1];
  if (!pj) throw new Error('ไม่เจอรายการสินค้า ZP');
  const prod = JSON.parse(pj).filter(p => p.sku === sku)[0];
  if (!prod) throw new Error('ไม่เจอรหัส ' + sku + ' ใน ZP');
  const f = formFields(html, /action="\/batch\/sale"/);
  f.customer_id = ZP_CUSTOMER; f.note = note;
  f.items = JSON.stringify([{ product_id: prod.id, qty: qty }]);
  const r = zpPost(z, '/batch/sale', f);
  let j = {};
  try { j = JSON.parse(r.getContentText()); } catch (e) {}
  if (!j.ok) throw new Error((j.rows && j.rows[0] && j.rows[0].message) || j.error || ('ZP ตอบ ' + r.getResponseCode()));
}

// ---------- ติดตั้งครั้งแรก (รัน 1 ครั้ง) ----------
function setup() {
  const id = props().getProperty('SHEET_ID');
  const ss = id ? SpreadsheetApp.openById(id) : SpreadsheetApp.create('คิวคืน ZP (ระบบตรวจ SN ของคืน)');
  props().setProperty('SHEET_ID', ss.getId());
  let q = ss.getSheetByName(Q);
  if (!q) { q = ss.getSheets()[0]; q.setName(Q); }
  q.getRange(1, 1, 1, HEAD.length).setValues([HEAD]).setFontWeight('bold');
  q.setFrozenRows(1);
  q.getRange(2, C['SN'], q.getMaxRows() - 1, 1).setNumberFormat('@');
  q.getRange(2, C['สถานะ'], q.getMaxRows() - 1, 1).setDataValidation(
    SpreadsheetApp.newDataValidation().requireValueInList(['รอ', 'ระงับ', 'เสร็จ', 'ต้องทำมือ', 'ไม่ใช่ ZP'], true).build());
  if (!ss.getSheetByName(SUM)) ss.insertSheet(SUM);
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'processZpQueue').forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('processZpQueue').timeBased().atHour(18).nearMinute(0).everyDays(1).inTimezone('Asia/Bangkok').create();
  writeSummary();
  Logger.log('ชีต: ' + ss.getUrl());
}
