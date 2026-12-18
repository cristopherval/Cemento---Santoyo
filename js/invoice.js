/* Invoice controller — free-text description, manual TOTAL & AMOUNT PAID,
   auto BALANCE DUE = total - paid. Always rendered in English.
   Each new invoice starts blank (customer fields, total, paid, customer signature).
   The CEO signature is remembered on the device until cleared. */
(function (global) {
  const $ = (id) => document.getElementById(id);
  let currentRecord = null;       // record being previewed
  let lastQuote = null;           // snapshot from calculator (for history reference)
  let linkedQuoteId = null;       // id of the quote this invoice belongs to
  let custPad = null;             // customer signature pad
  let signMode = 'digital';       // 'digital' = customer signs on screen | 'physical' = signs on paper

  /* ---------- Signature pad factory (finger / mouse) ---------- */
  function makeSignaturePad(canvasId, restoreDataUrl, onChange) {
    const canvas = $(canvasId);
    if (!canvas) return null;
    const ctx = canvas.getContext('2d');
    const ratio = Math.max(window.devicePixelRatio || 1, 1);
    const rect = canvas.getBoundingClientRect();
    const cssW = rect.width || 240, cssH = rect.height || 66;
    canvas.width = cssW * ratio;
    canvas.height = cssH * ratio;
    ctx.scale(ratio, ratio);
    ctx.lineWidth = 2.4; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    ctx.strokeStyle = '#13203a'; ctx.fillStyle = '#13203a';
    let drawing = false, last = null, mid = null, dirty = false;

    function pos(e) {
      const r = canvas.getBoundingClientRect();
      const t = e.touches ? e.touches[0] : e;
      return { x: t.clientX - r.left, y: t.clientY - r.top };
    }
    function start(e) {
      e.preventDefault(); drawing = true; last = pos(e); mid = last;
      // small dot so a quick tap still leaves a mark
      ctx.beginPath(); ctx.arc(last.x, last.y, ctx.lineWidth / 2, 0, Math.PI * 2); ctx.fill();
      dirty = true;
    }
    // quadratic-curve smoothing between midpoints → clean, natural strokes
    function move(e) {
      if (!drawing) return; e.preventDefault();
      const p = pos(e);
      const newMid = { x: (last.x + p.x) / 2, y: (last.y + p.y) / 2 };
      ctx.beginPath();
      ctx.moveTo(mid.x, mid.y);
      ctx.quadraticCurveTo(last.x, last.y, newMid.x, newMid.y);
      ctx.stroke();
      last = p; mid = newMid; dirty = true;
    }
    function end() { if (drawing) { drawing = false; if (onChange) onChange(); } }

    canvas.addEventListener('pointerdown', start);
    canvas.addEventListener('pointermove', move);
    window.addEventListener('pointerup', end);

    const pad = {
      clear() { ctx.clearRect(0, 0, canvas.width, canvas.height); dirty = false; if (onChange) onChange(); },
      isEmpty() { return !dirty; },
      toDataURL() { return dirty ? canvas.toDataURL('image/png') : ''; },
      restore(url) {
        if (!url) return;
        const img = new Image();
        img.onload = () => { ctx.drawImage(img, 0, 0, cssW, cssH); dirty = true; };
        img.src = url;
      }
    };
    if (restoreDataUrl) pad.restore(restoreDataUrl);
    return pad;
  }

  // build the pads after the modal is visible (so canvas has measurable size)
  function initPads(rec, mode) {
    // CEO signature is a fixed image (assets/firma.png); only the customer signs.
    custPad = mode === 'digital' ? makeSignaturePad('custSigCanvas', rec.customerSignature, scheduleBuild) : null;
    scheduleBuild(); // warm the export cache as soon as the invoice is shown
  }

  // save the customer signature into the record
  function persistSignature() {
    if (!currentRecord) return;
    if (custPad) currentRecord.customerSignature = custPad.toDataURL();
    Storage.saveRecord(currentRecord);
    App.refreshHistory();
  }

  /* ---------- Description checklist (fills the Description live) ---------- */
  function renderDescChecklist() {
    const wrap = $('descChecklist');
    if (!wrap) return;
    wrap.innerHTML = (AppData.DESC_ITEMS || []).map((label, i) =>
      `<label class="check"><input type="checkbox" data-desc-i="${i}" /><span>${escapeHtml(label)}</span></label>`
    ).join('');
    wrap.querySelectorAll('input[data-desc-i]').forEach((c) =>
      c.addEventListener('change', onDescEdited));
  }

  // A checkbox tick or leaving the Description field: rebuild the text and, if the
  // invoice is already saved, store it right away — otherwise leaving the screen
  // without opening the preview would lose the change. A brand-new invoice is
  // still only saved on preview, so no invoice number is spent just by ticking.
  function onDescEdited() {
    syncDescFromChecklist();
    if (!currentRecord) return;
    const desc = $('inv_desc').value;
    if (currentRecord.description === desc) return;
    currentRecord.description = desc;
    Storage.saveRecord(currentRecord);   // stamps updatedAt + queues sync
    App.refreshHistory();
  }

  // Fixed divider + heading that precede the checklist items.
  const DESC_SEP = '------------------------';
  const DESC_HEAD = 'Materials';

  // Checklist items that also show quantity × price from the quote's calculator,
  // e.g. "10 Dirt Trucks x $140.00 = $1,400.00". label → { material id, plural }.
  const PRICED_DESC = { 'Dirt Truck': { id: 'dirt_truck', plural: 'Dirt Trucks' } };

  // The calculator numbers to price those lines with: the linked quote as it is
  // NOW (it may have been edited after the invoice was created), falling back to
  // the snapshot stored on the invoice when the quote is gone.
  function currentCalc() {
    const q = linkedQuoteId ? Storage.getQuote(linkedQuoteId) : null;
    return (q && q.calc) || lastQuote;
  }

  // The line a checked item writes into the description. Priced items fall back
  // to the bare name when there's no quote or its quantity is 0 (e.g. "Nuevo").
  function descLine(label) {
    const p = PRICED_DESC[label];
    const calc = currentCalc();
    const m = p && calc && (calc.materials || []).find((x) => x.id === p.id);
    const qty = m ? Calc.num(m.qty) : 0;
    if (!qty) return label;
    const price = Calc.num(m.price);
    const qtyTxt = String(Calc.round2(qty));
    return `${qtyTxt} ${qty === 1 ? label : p.plural} x ${Calc.fmtMoney(price)} = ${Calc.fmtMoney(qty * price)}`;
  }

  // The "Footing" checkbox writes one line per footing section of the quote:
  // "Footing 1: 100 ft x 12 in x 12 in = 3.70 yd³" (numbered only when there are
  // several). Sections still at 0 are skipped; with no footing at all the box
  // just writes the bare name, like the other items.
  const FOOTING_LABEL = 'Footing';
  const FOOTING_LINE = /^Footing( \d+)?: .* = [\d.,]+ yd³$/;
  function footingLines() {
    const calc = currentCalc();
    const list = !calc ? [] : [calc.footing].concat(calc.footings || [])
      .filter((s) => s && Calc.num(s.cuyd) > 0);
    if (!list.length) return [FOOTING_LABEL];
    return list.map((s, i) => {
      const name = list.length > 1 ? `${FOOTING_LABEL} ${i + 1}` : FOOTING_LABEL;
      return `${name}: ${Calc.num(s.length)} ft x ${Calc.num(s.width)} in x ${Calc.num(s.depth)} in = ${Calc.fmtNum(s.cuyd)} yd³`;
    });
  }

  // The "Concrete Demolition" checkbox: one line per demolition section, Sq.Ft.
  // only — never the price: "Concrete Demolition: 20 ft x 10 ft x 4 in = 200.00 sq ft".
  // Same rules as Footing (numbered when several, bare name when there's none).
  const DEMO_LABEL = 'Concrete Demolition';
  const DEMO_LINE = /^Concrete Demolition( \d+)?: .* = [\d.,]+ sq ft$/;
  function demoLines() {
    const calc = currentCalc();
    const list = !calc ? [] : [calc.demolition].concat(calc.demolitions || [])
      .filter((s) => s && Calc.num(s.area) > 0);
    if (!list.length) return [DEMO_LABEL];
    return list.map((s, i) => {
      const name = list.length > 1 ? `${DEMO_LABEL} ${i + 1}` : DEMO_LABEL;
      const depth = Calc.num(s.depth) ? ` x ${Calc.num(s.depth)} in` : '';
      return `${name}: ${Calc.num(s.length)} ft x ${Calc.num(s.width)} ft${depth} = ${Calc.fmtNum(s.area)} sq ft`;
    });
  }

  // The line(s) a checked item writes. Everything writes one line except Footing
  // and Concrete Demolition, which write one per section.
  function descLines(label) {
    if (label === FOOTING_LABEL) return footingLines();
    if (label === DEMO_LABEL) return demoLines();
    return [descLine(label)];
  }

  // Index of the checklist item a description line belongs to (-1 if it's the
  // user's own text). Priced and footing lines match whatever numbers they carry.
  function descItemIndex(line) {
    const t = line.trim();
    return (AppData.DESC_ITEMS || []).findIndex((label) => {
      if (t === label) return true;
      if (label === FOOTING_LABEL) return FOOTING_LINE.test(t);
      if (label === DEMO_LABEL) return DEMO_LINE.test(t);
      const p = PRICED_DESC[label];
      return !!p && new RegExp(`^[\\d.,]+ (${label}|${p.plural}) x \\$[\\d.,]+ = \\$[\\d.,]+$`).test(t);
    });
  }

  // Rebuild the description: hand-typed text on top, the divider, then the
  // checked items. The checklist block is regenerated from the checkboxes, so
  // deleting those lines by hand does nothing — they only go away by unticking.
  function syncDescFromChecklist() {
    const ta = $('inv_desc'), wrap = $('descChecklist');
    if (!ta || !wrap) return;
    const all = AppData.DESC_ITEMS || [];
    const checked = Array.prototype.slice.call(wrap.querySelectorAll('input[data-desc-i]'))
      .filter((c) => c.checked)
      .reduce((lines, c) => lines.concat(descLines(all[+c.dataset.descI])), []);
    // anything that isn't the divider, the heading or a checklist item is the user's own text
    const custom = (ta.value || '').split('\n')
      .filter((l) => l.trim() !== DESC_SEP && l.trim() !== DESC_HEAD && descItemIndex(l) < 0);
    while (custom.length && custom[custom.length - 1].trim() === '') custom.pop();
    const next = checked.length ? custom.concat([DESC_SEP, DESC_HEAD], checked) : custom;
    const value = next.join('\n');
    if (ta.value !== value) ta.value = value;   // don't touch the caret if nothing changed
    scheduleBuild();
  }

  // Tick the boxes for items already present in the description text.
  function syncChecklistFromDesc() {
    const ta = $('inv_desc'), wrap = $('descChecklist');
    if (!ta || !wrap) return;
    const present = (ta.value || '').split('\n').map(descItemIndex);
    wrap.querySelectorAll('input[data-desc-i]').forEach((c) => {
      c.checked = present.indexOf(+c.dataset.descI) >= 0;
    });
  }

  /* ---------- Totals ---------- */
  function recompute() {
    const total = Calc.num($('inv_total_input').value);
    const paid = Calc.num($('inv_paid').value);
    const balance = total - paid;
    $('inv_balance').textContent = Calc.fmtMoney(balance);
    return { total, paid, balance };
  }

  /* ---------- Start a fresh, blank invoice ---------- */
  // total & amount paid stay EMPTY by request; customer fields & signature reset; CEO kept.
  function startNew(quote) {
    lastQuote = quote || null;
    linkedQuoteId = null;
    currentRecord = null;
    custPad = null;
    ['inv_name', 'inv_phone', 'inv_address', 'inv_email', 'inv_desc',
     'inv_total_input', 'inv_paid'].forEach((id) => { $(id).value = ''; });
    $('inv_date').value = todayISO();
    recompute();
    syncChecklistFromDesc();
    showSignStatus(null);
  }

  /* ---------- Build an invoice from a saved quote ---------- */
  // Prefills customer + TOTAL (= Sq.Ft. price, editable). If the quote already
  // has an invoice, that invoice is reopened for preview/reprint instead.
  function fromQuote(quote) {
    const existing = quote.invoiceId
      ? Storage.getHistory().find((r) => r.id === quote.invoiceId) : null;
    // Coming back to the same quote's invoice that isn't saved yet: keep the
    // draft (ticked boxes, amounts, notes) instead of wiping it.
    const sameDraft = !existing && !currentRecord && linkedQuoteId === quote.id;
    linkedQuoteId = quote.id;
    if (existing) { loadRecord(existing); return; }
    if (sameDraft) {
      syncDescFromChecklist();   // refresh priced lines in case the quote changed
      App.showView('view-invoice');
      window.scrollTo({ top: 0 });
      return;
    }

    currentRecord = null;
    custPad = null;
    lastQuote = quote.calc || null;
    const cust = quote.customer || {};
    $('inv_name').value = cust.name || '';
    $('inv_phone').value = cust.phone || '';
    $('inv_address').value = cust.address || '';
    $('inv_email').value = cust.email || '';
    $('inv_desc').value = quote.title || '';
    syncChecklistFromDesc();
    const charged = Calc.round2(Calc.quoteCharged(quote.calc));   // Sq.Ft. price + demolition
    $('inv_total_input').value = charged || '';
    $('inv_paid').value = '';
    $('inv_date').value = todayISO();
    recompute();
    showSignStatus(null);
    App.showView('view-invoice');
    window.scrollTo({ top: 0 });
  }

  // Link a saved invoice back to its quote and advance the quote status.
  // The customer data is shared between the quote and its invoice, so push the
  // invoice's customer onto the quote (bidirectional sync — last save wins).
  function linkInvoiceToQuote(rec) {
    if (!linkedQuoteId) return;
    const q = Storage.getQuote(linkedQuoteId);
    if (!q) return;
    q.invoiceId = rec.id;
    q.customer = Object.assign({}, rec.customer);
    if (q.status === 'pendiente') q.status = 'aceptada';
    Storage.saveQuote(q);
    if (global.Quotes) Quotes.renderList();
  }

  /* ---------- Keep Finance in step with the invoice ---------- */
  // What the invoice said before this save: the stored copy, or for a brand-new
  // invoice the values it starts with (the quote's charged amount, nothing paid).
  function invoiceBaseline(id) {
    const saved = id ? Storage.getHistory().find((r) => r.id === id) : null;
    if (saved) return { total: Calc.round2(saved.total), paid: Calc.round2(saved.paid) };
    return { total: Calc.round2(Calc.quoteCharged(lastQuote)), paid: 0 };
  }

  // After saving: if TOTAL or AMOUNT PAID changed, pass just those to the job
  // confirmed from the same quote (if there is one).
  function syncJobFromInvoice(before, rec) {
    const q = rec.quoteId ? Storage.getQuote(rec.quoteId) : null;
    if (!q || !q.jobId || !global.Finance) return;
    const changes = {};
    if (Calc.round2(rec.total) !== before.total) changes.total = rec.total;
    if (Calc.round2(rec.paid) !== before.paid) changes.paid = rec.paid;
    if (Object.keys(changes).length) Finance.updateFromInvoice(q.jobId, changes);
  }

  /* ---------- Build a record from the form ---------- */
  function buildRecord(number) {
    syncDescFromChecklist();   // make sure the saved description keeps the checklist block
    const t = recompute();
    return {
      id: currentRecord ? currentRecord.id : 'inv_' + makeId(),
      number: currentRecord ? currentRecord.number : number,
      date: $('inv_date').value || todayISO(),
      customer: {
        name: $('inv_name').value, phone: $('inv_phone').value,
        address: $('inv_address').value, email: $('inv_email').value
      },
      description: $('inv_desc').value,
      total: Calc.round2(t.total),
      paid: Calc.round2(t.paid),
      balance: Calc.round2(t.balance),
      customerSignature: currentRecord ? currentRecord.customerSignature : '',
      ceoSignature: currentRecord ? currentRecord.ceoSignature : Storage.getCeoSignature(),
      signMode: signMode,
      // keep the remote-signing fields so editing a signed invoice doesn't lose them
      signToken: currentRecord ? currentRecord.signToken : null,
      signStatus: currentRecord ? currentRecord.signStatus : null,
      signedAt: currentRecord ? currentRecord.signedAt : null,
      quote: lastQuote,
      quoteId: linkedQuoteId,
      savedAt: todayISO()
    };
  }

  /* ---------- Render the printable invoice sheet (English, matches original) ---------- */
  function renderSheet(rec, mode, targetId) {
    const c = AppData.COMPANY;
    const notes = AppData.INVOICE_NOTES.map((n) => `<li>${escapeHtml(n)}</li>`).join('');
    // customer signature: interactive canvas (digital) or blank line (physical / on paper)
    // or, if already signed, the saved signature image.
    // SECURITY: the signature can arrive from an untrusted remote signer, so only
    // render it if it's strictly a base64 image data-URL (otherwise drop it).
    const sig = safeSignature(rec.customerSignature);
    const custSpot = sig
      ? `<img src="${sig}" class="isheet__ceosign-img" alt="" />`
      : (mode === 'digital' ? `<canvas id="custSigCanvas" class="isheet__sigpad"></canvas>` : ``);

    $(targetId || 'invoiceSheet').innerHTML = `
      <div class="isheet">
        <img src="assets/logo.png" class="isheet__wm" alt="" />

        <div class="isheet__titlewrap">
          <div class="isheet__title">${c.name}</div>
          <div class="isheet__title isheet__title--reflect" aria-hidden="true">${c.name}</div>
        </div>
        <div class="isheet__invoice-label">INVOICE</div>

        <div class="isheet__head">
          <div class="isheet__company">
            <strong>CEO: ${c.ceo}</strong>
            <span>Phone Number: ${c.phone}</span>
            <a class="isheet__link" href="mailto:${c.email}">${c.email}</a>
            <span>Facebook : ${c.facebook}</span>
            <span>Website: ${c.website}</span>
            <span>Adress : ${c.address}</span>
            <span class="gap"></span>
            <span>Service to : ${escapeHtml(rec.customer.name || '')}</span>
            <span>Phone: ${escapeHtml(rec.customer.phone || '')}</span>
            <span>Adress: ${escapeHtml(rec.customer.address || '')}</span>
            <span>Email Adress: ${escapeHtml(rec.customer.email || '')}</span>
          </div>
          <div class="isheet__numbers">
            <div class="row"><span class="lbl">INVOICE #</span><span class="val">${rec.number}</span></div>
            <div class="row"><span class="lbl">INVOICE DATE</span><span class="val">${fmtDate(rec.date)}</span></div>
          </div>
        </div>

        <table class="isheet__table">
          <thead><tr><th>Description</th><th colspan="2">Amount</th></tr></thead>
          <tbody>
            <tr>
              <td class="isheet__desc" rowspan="4">${escapeHtml(rec.description || '')}</td>
              <td class="isheet__notes" colspan="2"><ul>${notes}</ul></td>
            </tr>
            <tr><td class="isheet__sumlbl">TOTAL</td><td class="num">${Calc.fmtMoney(rec.total)}</td></tr>
            <tr><td class="isheet__sumlbl">AMOUNT PAID</td><td class="num">${Calc.fmtMoney(rec.paid)}</td></tr>
            <tr><td class="isheet__sumlbl">BALANCE DUE $</td><td class="num">${Calc.fmtMoney(rec.balance)}</td></tr>
          </tbody>
        </table>

        <div class="isheet__signs">
          <div class="isheet__sign">
            <div class="sigspot">${custSpot}</div>
            <span class="line"></span>
            <small>Customer Signature</small>
          </div>
          <div class="isheet__sign">
            <div class="sigspot">
              <img src="assets/firma.png" class="isheet__ceosign-img" alt="" />
            </div>
            <span class="line"></span>
            <small class="strong">${c.ceo}</small>
            <small>CEO</small>
            <small>Date ${fmtDate(rec.date)}</small>
          </div>
        </div>
      </div>`;
  }

  /* ---------- Signature-choice dialog before showing the invoice ---------- */
  function requestPreview() {
    // already signed (e.g. remotely via link) → keep that signature, just preview
    if (currentRecord && currentRecord.customerSignature) {
      doPreview(currentRecord.signMode || 'digital');
      return;
    }
    App.openModal('signChoiceModal');
  }

  async function doPreview(mode) {
    signMode = mode;
    const number = currentRecord ? currentRecord.number
      : (window.Cloud ? await Cloud.nextInvoiceNumber() : Storage.nextInvoiceNumber());
    const before = invoiceBaseline(currentRecord && currentRecord.id);
    currentRecord = buildRecord(number);
    Storage.saveRecord(currentRecord);
    linkInvoiceToQuote(currentRecord);
    syncJobFromInvoice(before, currentRecord);
    renderSheet(currentRecord, mode);
    App.openModal('invoiceModal');
    initPads(currentRecord, mode);
    configureSigbar(mode);
    App.refreshHistory();
    App.toast(I18n.t('saved'));
  }

  function configureSigbar(mode) {
    const hint = document.querySelector('.modal__sigbar > span');
    if (hint) hint.textContent = I18n.t(mode === 'physical' ? 'sign_hint_physical' : 'sign_hint_digital');
    const clearCust = $('clearCustBtn');
    if (clearCust) clearCust.style.display = mode === 'physical' ? 'none' : '';
  }

  function loadRecord(rec) {
    currentRecord = rec;
    lastQuote = rec.quote || null;
    linkedQuoteId = rec.quoteId || linkedQuoteId;
    signMode = rec.signMode || 'digital';
    $('inv_name').value = rec.customer.name || '';
    $('inv_phone').value = rec.customer.phone || '';
    $('inv_address').value = rec.customer.address || '';
    $('inv_email').value = rec.customer.email || '';
    $('inv_desc').value = rec.description || '';
    $('inv_total_input').value = rec.total || '';
    $('inv_paid').value = rec.paid || '';
    $('inv_date').value = rec.date || todayISO();
    recompute();
    syncChecklistFromDesc();
    syncDescFromChecklist();   // refresh the Dirt Truck and footing lines with the quote's current numbers
    showSignStatus(rec);
    // Land on the editable form (not the read-only preview) so a saved/signed
    // invoice can still be edited. Preview/print/share are one tap away.
    App.showView('view-invoice');
    // if it's still awaiting signature, ask the cloud right away in case the
    // customer already signed (refreshOpen will flip the status when it lands)
    if (rec.signStatus === 'pending' && window.Cloud && Cloud.isOnline && Cloud.isOnline()) {
      Cloud.pullAll();
    }
  }

  /* ---------- Export (share-only, pre-generated in the background) ---------- */
  let cachedPdfBlob = null;     // ready-to-share PDF
  let exportsDirty = true;      // signatures changed → cache needs rebuilding
  let buildPromise = null;      // in-flight build (so taps await it)
  let buildTimer = null;

  // Render the invoice off-screen at full letter width (660px) so the export keeps
  // the right proportions on mobile and the on-screen sheet never flickers.
  async function renderCanvas() {
    const live = $('invoiceSheet').querySelector('.isheet');
    if (!live) return null;
    const holder = document.createElement('div');
    holder.style.cssText = 'position:fixed;left:-10000px;top:0;width:660px;background:#fff;z-index:-1;';
    const clone = live.cloneNode(true);
    clone.style.width = '660px';
    clone.style.maxWidth = 'none';
    // cloneNode doesn't copy canvas pixels — swap each live signature canvas for an
    // <img> of its drawing so html2canvas captures the signatures.
    const liveC = live.querySelectorAll('canvas');
    const cloneC = clone.querySelectorAll('canvas');
    liveC.forEach((lc, i) => {
      const cc = cloneC[i];
      if (!cc || !cc.parentNode) return;
      try {
        const img = new Image();
        img.src = lc.toDataURL('image/png');
        img.width = lc.clientWidth || 240;
        img.height = lc.clientHeight || 66;
        img.className = lc.className;
        cc.parentNode.replaceChild(img, cc);
      } catch (e) {}
    });
    holder.appendChild(clone);
    document.body.appendChild(holder);
    try {
      return await html2canvas(clone, { scale: 2, backgroundColor: '#ffffff', useCORS: true, windowWidth: 1024 });
    } finally {
      holder.remove();
    }
  }

  // Build the PDF once (single html2canvas) and cache it.
  function buildExports() {
    if (buildPromise) return buildPromise;
    buildPromise = (async () => {
      const canvas = await renderCanvas();
      if (!canvas) return;
      const imgData = canvas.toDataURL('image/png');
      const { jsPDF } = window.jspdf;
      const pdf = new jsPDF({ unit: 'pt', format: 'letter' });
      const pw = pdf.internal.pageSize.getWidth();
      const ph = pdf.internal.pageSize.getHeight();
      const ratio = Math.min(pw / canvas.width, ph / canvas.height);
      pdf.addImage(imgData, 'PNG', (pw - canvas.width * ratio) / 2, 20, canvas.width * ratio, canvas.height * ratio);
      cachedPdfBlob = pdf.output('blob');
      exportsDirty = false;
    })().finally(() => { buildPromise = null; });
    return buildPromise;
  }

  // Warm the cache shortly after the invoice opens / after each signature stroke,
  // so a button tap can share instantly (Android needs share() inside the gesture).
  function scheduleBuild() {
    exportsDirty = true;
    clearTimeout(buildTimer);
    buildTimer = setTimeout(() => { buildExports().catch(() => {}); }, 400);
  }

  // Share-only: open the native share sheet. No download, no new tab.
  async function shareBlob(blob, name, type) {
    if (!blob) { App.toast('Error'); return; }
    const file = new File([blob], name, { type });
    if (navigator.share && (!navigator.canShare || navigator.canShare({ files: [file] }))) {
      try { await navigator.share({ files: [file], title: name }); }
      catch (e) { if (e && e.name !== 'AbortError') App.toast(I18n.t('share_unsupported')); }
    } else {
      App.toast(I18n.t('share_unsupported'));
    }
  }

  async function ensureExports() {
    if (exportsDirty || !cachedPdfBlob) await buildExports();
  }

  async function doPdf() {
    persistSignature();
    try {
      await ensureExports();
      await shareBlob(cachedPdfBlob, `invoice-${currentRecord.number}.pdf`, 'application/pdf');
    } catch (e) { App.toast('Error: ' + e.message); }
  }

  /* ---------- Remote signing (contractor side) ---------- */
  // Re-sync the currently open invoice's signature status from local storage
  // (called after every cloud pull) so "Pendiente de firma" flips to "Firmado"
  // by itself when the customer signs.
  function refreshOpen() {
    if (!currentRecord) return;
    const fresh = Storage.getHistory().find((r) => r.id === currentRecord.id);
    if (!fresh) return;
    if (fresh.signStatus !== currentRecord.signStatus
        || fresh.customerSignature !== currentRecord.customerSignature) {
      currentRecord = fresh;
      showSignStatus(fresh);
      if (fresh.signStatus === 'signed') App.toast(I18n.t('status_signed'));
    }
  }

  function showSignStatus(rec) {
    // show the "clear signature" button whenever a customer signature exists
    const clearBtn = $('clearCustSignBtn');
    if (clearBtn) clearBtn.hidden = !(rec && (rec.signStatus === 'signed' || rec.customerSignature));
    const el = $('invSignStatus');
    if (!el) return;
    if (!rec || !rec.signStatus) { el.hidden = true; el.textContent = ''; el.removeAttribute('data-state'); return; }
    el.hidden = false;
    if (rec.signStatus === 'signed') {
      // signedAt is a UTC timestamp (set by Supabase): show the local day it was signed
      el.textContent = I18n.t('status_signed') + (rec.signedAt ? ' · ' + fmtDate(Calc.localDateOf(rec.signedAt)) : '');
      el.dataset.state = 'signed';
    } else {
      el.textContent = I18n.t('status_pending_sign');
      el.dataset.state = 'pending';
    }
  }

  // Wipe the customer signature so a wrong/bad one can be re-collected:
  // re-send the link or print for a physical signature.
  async function clearCustomerSignature() {
    if (!currentRecord || !currentRecord.customerSignature) return;
    if (!await App.confirm({ title: I18n.t('clear_cust_sign'), message: I18n.t('confirm_clear_sign') })) return;
    currentRecord.customerSignature = '';
    currentRecord.signStatus = null;
    currentRecord.signedAt = null;
    Storage.saveRecord(currentRecord);             // stamps updatedAt + queues sync
    if (window.Cloud && Cloud.flushQueue) Cloud.flushQueue();   // push the cleared version now
    showSignStatus(currentRecord);
    App.refreshHistory();
    App.toast(I18n.t('sign_cleared'));
  }

  // Save the invoice (assign number, persist, link to quote) if not saved yet.
  async function ensureSaved() {
    if (currentRecord) return currentRecord;
    signMode = 'digital';
    const number = window.Cloud ? await Cloud.nextInvoiceNumber() : Storage.nextInvoiceNumber();
    const before = invoiceBaseline(null);
    currentRecord = buildRecord(number);
    Storage.saveRecord(currentRecord);
    linkInvoiceToQuote(currentRecord);
    syncJobFromInvoice(before, currentRecord);
    App.refreshHistory();
    return currentRecord;
  }

  async function sendForSignature() {
    if (!window.Cloud || !Cloud.hasConfig() || !Cloud.isOnline()) { App.toast(I18n.t('sign_need_online')); return; }
    await ensureSaved();
    if (!currentRecord) return;

    if (!currentRecord.signToken) {
      currentRecord.signToken = (window.crypto && crypto.randomUUID)
        ? crypto.randomUUID()
        : (Date.now().toString(36) + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2));
    }
    currentRecord.signStatus = 'pending';
    Storage.saveRecord(currentRecord);   // stamps updatedAt + queues sync
    showSignStatus(currentRecord);

    App.toast(I18n.t('sync_busy'));
    const ok = await Cloud.sendForSignature(currentRecord);
    if (!ok) { App.toast(I18n.t('sign_need_online')); return; }

    const link = location.origin + location.pathname + '?sign=' + encodeURIComponent(currentRecord.id)
      + '&t=' + encodeURIComponent(currentRecord.signToken);
    const msg = I18n.t('sign_link_msg').replace('{n}', currentRecord.number);
    try {
      if (navigator.share) { await navigator.share({ title: 'Invoice #' + currentRecord.number, text: msg, url: link }); return; }
    } catch (e) { if (e && e.name === 'AbortError') return; }
    // fallback: copy to clipboard
    try { await navigator.clipboard.writeText(link); App.toast(I18n.t('sign_link_copied')); }
    catch (e) { window.prompt(I18n.t('sign_link_copied'), link); }
  }

  /* ---------- Remote signing (guest / customer side) ---------- */
  let guestCtx = null;
  async function startGuestSigning(id, token) {
    const view = $('signView');
    if (view) view.hidden = false;
    setGuestMsg(I18n.t('sign_loading'));
    let rec;
    try { rec = await Cloud.getInvoiceForSigning(id, token); }
    catch (e) { console.error('[sign] RPC error:', e); setGuestMsg(I18n.t('sign_invalid')); return; }
    if (!rec) { console.warn('[sign] invoice not found for id/token', id); setGuestMsg(I18n.t('sign_invalid')); return; }

    guestCtx = { id, token, rec };
    renderSheet(rec, 'digital', 'signSheet');
    setGuestMsg('');

    const already = rec.signStatus === 'signed' || rec.customerSignature;
    const bar = $('signBar');
    if (already) {
      if (bar) bar.hidden = true;
      setGuestBanner(I18n.t('sign_already'));
      return;
    }
    // create the signature pad on the freshly rendered canvas
    guestCtx.pad = makeSignaturePad('custSigCanvas');
    const clearBtn = $('signClearBtn');
    if (clearBtn) clearBtn.onclick = () => { if (guestCtx.pad) guestCtx.pad.clear(); };
    const submitBtn = $('signSubmitBtn');
    if (submitBtn) submitBtn.onclick = guestSubmit;
  }

  async function guestSubmit() {
    if (!guestCtx || !guestCtx.pad) return;
    const sig = guestCtx.pad.toDataURL();
    if (!sig) { App.toast(I18n.t('sign_first')); return; }
    const submitBtn = $('signSubmitBtn');
    if (submitBtn) submitBtn.disabled = true;
    try {
      await Cloud.submitSignature(guestCtx.id, guestCtx.token, sig);
      const bar = $('signBar'); if (bar) bar.hidden = true;
      setGuestBanner(I18n.t('sign_thanks'));
    } catch (e) {
      if (submitBtn) submitBtn.disabled = false;
      App.toast('Error: ' + (e && e.message ? e.message : e));
    }
  }

  function setGuestMsg(text) {
    const el = $('signMsg');
    if (el) { el.textContent = text || ''; el.hidden = !text; }
  }
  function setGuestBanner(text) {
    const el = $('signBanner');
    if (el) { el.textContent = text || ''; el.hidden = !text; }
  }

  /* ---------- History ---------- */
  function renderHistory() {
    const wrap = $('historyList');
    if (!wrap) return; // invoices are now reached from their quote
    const list = Storage.getHistory();
    if (!list.length) { wrap.innerHTML = `<p class="muted">${I18n.t('empty_history')}</p>`; return; }
    wrap.innerHTML = list.map((r) => `
      <div class="histitem">
        <div class="histitem__info">
          <strong>#${r.number}</strong>
          <span>${escapeHtml(r.customer.name || '—')}</span>
          <small>${fmtDate(r.date)} · ${Calc.fmtMoney(r.total)}</small>
        </div>
        <div class="histitem__actions">
          <button class="btn btn--sm btn--ghost" data-open="${r.id}">${I18n.t('open')}</button>
          <button class="btn btn--sm btn--danger" data-del="${r.id}">${I18n.t('delete')}</button>
        </div>
      </div>`).join('');
    wrap.querySelectorAll('[data-open]').forEach((b) => b.addEventListener('click', () => {
      const rec = Storage.getHistory().find((r) => r.id === b.dataset.open);
      if (rec) loadRecord(rec);
    }));
    wrap.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', () => {
      Storage.deleteRecord(b.dataset.del); renderHistory();
    }));
  }

  /* ---------- helpers ---------- */
  function todayISO() { return Calc.todayISO(); }   // local date, not UTC
  function fmtDate(iso) {
    if (!iso) return '';
    const [y, m, d] = iso.split('-');
    if (!d) return iso;
    return `${+m}/${+d}/${y}`;
  }
  function makeId() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
  function downloadBlob(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }
  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  // Only allow a clean base64 image data-URL; reject anything else (anti-XSS).
  function safeSignature(s) {
    return /^data:image\/(png|jpeg|jpg);base64,[A-Za-z0-9+/=\s]+$/.test(s || '') ? s : '';
  }

  function init() {
    $('inv_date').value = todayISO();
    renderDescChecklist();
    // restore the protected block if the user edited/deleted it by hand
    $('inv_desc').addEventListener('blur', onDescEdited);
    $('inv_total_input').addEventListener('input', recompute);
    $('inv_paid').addEventListener('input', recompute);
    $('previewInvoiceBtn').addEventListener('click', requestPreview);
    $('pdfInvoiceBtn').addEventListener('click', doPdf);
    const sendSign = $('sendSignBtn');
    if (sendSign) sendSign.addEventListener('click', sendForSignature);
    const clearSign = $('clearCustSignBtn');
    if (clearSign) clearSign.addEventListener('click', clearCustomerSignature);

    const newBtn = $('newInvoiceBtn');
    if (newBtn) newBtn.addEventListener('click', () => { startNew(null); App.toast(I18n.t('new_invoice')); });

    // signature-choice dialog
    $('choiceDigital').addEventListener('click', () => { App.closeModal('signChoiceModal'); doPreview('digital'); });
    $('choicePhysical').addEventListener('click', () => { App.closeModal('signChoiceModal'); doPreview('physical'); });
    document.querySelectorAll('[data-close-choice]').forEach((el) =>
      el.addEventListener('click', () => App.closeModal('signChoiceModal')));

    const clearCust = $('clearCustBtn');
    if (clearCust) clearCust.addEventListener('click', () => { if (custPad) { custPad.clear(); persistSignature(); } });

    document.addEventListener('i18n:changed', renderHistory);
    renderHistory();
    recompute();
  }

  global.Invoice = { init, startNew, fromQuote, renderHistory, startGuestSigning, refreshOpen };
})(window);
