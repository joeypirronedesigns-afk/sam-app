const puppeteerCore = require('puppeteer-core');
const { checkGate } = require('./_gate');

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  let browser;

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    const { type, playbookData, leadMagnetData, brandData, nextToolData } = body;
    if (playbookData && nextToolData) playbookData.nextToolData = nextToolData;

    // v9.113.3 — Voice DNA gate
    const _gate = await checkGate({
      req,
      email: body.email || body.userEmail || '',
      userId: body.userId || 'anon',
      tool: 'PDF Export',
      descriptor: 'Save your playbook as a clean PDF.',
      ctaAnonymous: 'Sign in to download.',
      ctaUnpaid: 'Subscribe to download — $39/month, every tool included, cancel anytime.'
    });
    if (!_gate.ok) return res.status(_gate.status).json(_gate.body);

    if (!type || (type !== 'playbook' && type !== 'leadmagnet')) {
      return res.status(400).json({ error: 'type must be playbook or leadmagnet' });
    }

    // ── CHANGED: inline title/content/html replaced by builder calls ──────────
    const html =
      type === 'playbook'
        ? buildPlaybookHTML(playbookData || {}, brandData || {})
        : buildLeadMagnetHTML(leadMagnetData || {}, brandData || {});
    // ─────────────────────────────────────────────────────────────────────────

    let puppeteer = puppeteerCore;
    let launchOptions = {};

    if (process.env.VERCEL) {
      const chromium = require('@sparticuz/chromium');

      launchOptions = {
        args: [...chromium.args, '--no-sandbox', '--disable-setuid-sandbox'],
        defaultViewport: chromium.defaultViewport,
        executablePath: await chromium.executablePath(),
        headless: chromium.headless,
        ignoreHTTPSErrors: true,
      };
    } else {
      puppeteer = require('puppeteer');

      launchOptions = {
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox'],
      };
    }

    browser = await puppeteer.launch(launchOptions);

    const page = await browser.newPage();
    await page.setContent(html, {
      waitUntil: 'domcontentloaded',
      timeout: 30000,
    });

    const pdf = await page.pdf({
      format: 'A4',
      printBackground: true,
      preferCSSPageSize: true,
      margin: {
        top: '0.5in',
        right: '0.5in',
        bottom: '0.5in',
        left: '0.5in',
      },
    });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${type}.pdf"`);
    return res.status(200).send(Buffer.from(pdf));
  } catch (error) {
    console.error('[api/pdf] error', {
      message: error?.message,
      stack: error?.stack,
    });

    return res.status(500).json({
      error: 'PDF generation failed',
      detail: error?.message || 'Unknown error',
    });
  } finally {
    if (browser) {
      try {
        await browser.close();
      } catch {}
    }
  }
};

// ─── CSS ──────────────────────────────────────────────────────────────────────

function sharedCSS(brandColor) {
  const bc = escapeHtml(brandColor || '#20808D');
  return `
    :root {
      --pdf-paper:        #FAFAF7;
      --pdf-surface:      #F4F2EC;
      --pdf-rule:         #E5E2DB;
      --pdf-rule-strong:  #C9C5BC;
      --pdf-ink:          #1A1815;
      --pdf-ink-soft:     #4A4640;
      --pdf-ink-muted:    #8B8680;
      --pdf-accent:       #20808D;
      --pdf-accent-soft:  rgba(32,128,141,0.08);
      --pdf-serif-accent: #8B3A2F;
      --pdf-brand:        ${bc};
    }

    @page { size: A4; margin: 0; }
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

    body {
      font-family: 'Inter', system-ui, sans-serif;
      font-size: 10.5pt;
      line-height: 1.65;
      color: var(--pdf-ink);
      background: var(--pdf-paper);
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }

    /* ── Page ───────────────────────────────────────────────────────── */
    .pdf-page {
      width: 794px;
      min-height: 1123px;
      background: var(--pdf-paper);
      page-break-after: always;
      page-break-inside: avoid;
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }
    .pdf-page:last-child { page-break-after: auto; }

    .pdf-page--cover    { padding: 48pt 72pt 36pt; }
    .pdf-page--interior { padding: 28pt 64pt 24pt; }

    /* ── Header ─────────────────────────────────────────────────────── */
    .pdf-header {
      display: flex;
      justify-content: space-between;
      align-items: baseline;
      padding-bottom: 8pt;
      border-bottom: 0.5pt solid var(--pdf-rule);
      margin-bottom: 24pt;
      flex-shrink: 0;
    }
    .pdf-header-left {
      font-family: 'Inter', sans-serif;
      font-size: 8pt;
      font-weight: 600;
      color: var(--pdf-ink-muted);
    }
    .pdf-header-right {
      font-family: 'JetBrains Mono', monospace;
      font-size: 8pt;
      color: var(--pdf-ink-muted);
    }

    /* ── Footer ─────────────────────────────────────────────────────── */
    .pdf-footer {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding-top: 8pt;
      border-top: 0.5pt solid var(--pdf-rule);
      margin-top: auto;
      flex-shrink: 0;
    }
    .pdf-footer span {
      font-family: 'JetBrains Mono', monospace;
      font-size: 7.5pt;
      color: var(--pdf-ink-muted);
    }

    /* ── Section content wrapper ─────────────────────────────────────── */
    .section-body { flex: 1; }

    /* ── Cover ───────────────────────────────────────────────────────── */
    .cover-brand {
      display: flex;
      align-items: center;
      gap: 12pt;
      margin-bottom: 12pt;
    }
    .brand-initial {
      width: 40pt;
      height: 40pt;
      border-radius: 4pt;
      background: var(--pdf-brand);
      display: flex;
      align-items: center;
      justify-content: center;
      font-family: 'Inter', sans-serif;
      font-size: 18pt;
      font-weight: 700;
      color: #fff;
      flex-shrink: 0;
    }
    .brand-name {
      font-family: 'Inter', sans-serif;
      font-size: 13pt;
      font-weight: 600;
      color: var(--pdf-ink);
      display: block;
    }
    .brand-handle {
      font-family: 'JetBrains Mono', monospace;
      font-size: 9pt;
      color: var(--pdf-ink-muted);
      display: block;
      margin-top: 2pt;
    }
    .cover-rule {
      height: 2pt;
      background: var(--pdf-brand);
      margin-bottom: 36pt;
    }
    .cover-doc-label {
      font-family: 'Inter', sans-serif;
      font-size: 8pt;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.12em;
      color: var(--pdf-ink-muted);
      margin-bottom: 12pt;
    }
    .cover-title {
      font-family: 'Instrument Serif', Georgia, serif;
      font-style: italic;
      font-size: 32pt;
      line-height: 1.2;
      color: var(--pdf-ink);
      margin-bottom: 16pt;
    }
    .cover-subtitle {
      font-family: 'Inter', sans-serif;
      font-size: 13pt;
      line-height: 1.55;
      color: var(--pdf-ink-soft);
      margin-bottom: 48pt;
    }
    .cover-dateline {
      font-family: 'JetBrains Mono', monospace;
      font-size: 8pt;
      color: var(--pdf-ink-muted);
      margin-bottom: 8pt;
    }
    .cover-dateline-rule {
      height: 0.5pt;
      background: var(--pdf-rule);
      margin-bottom: 36pt;
    }

    /* ── Section label ───────────────────────────────────────────────── */
    .section-label {
      font-family: 'Inter', sans-serif;
      font-size: 8pt;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.12em;
      color: var(--pdf-ink-muted);
      margin-bottom: 6pt;
    }
    .section-label-rule {
      height: 0.5pt;
      background: var(--pdf-rule);
      margin-bottom: 16pt;
    }
    .section-title {
      font-family: 'Instrument Serif', Georgia, serif;
      font-style: italic;
      font-size: 20pt;
      line-height: 1.3;
      color: var(--pdf-ink);
      margin-bottom: 12pt;
    }

    /* ── Body copy ───────────────────────────────────────────────────── */
    .body-copy {
      font-family: 'Inter', sans-serif;
      font-size: 10.5pt;
      line-height: 1.65;
      color: var(--pdf-ink-soft);
      margin-bottom: 16pt;
      white-space: pre-wrap;
      word-wrap: break-word;
    }

    /* ── Callout block ───────────────────────────────────────────────── */
    .callout-block {
      background: var(--pdf-surface);
      border-left: 3pt solid var(--pdf-accent);
      border-radius: 0 4pt 4pt 0;
      padding: 10pt 14pt;
      margin-bottom: 16pt;
      page-break-inside: avoid;
    }
    .callout-block p {
      font-family: 'Inter', sans-serif;
      font-size: 10pt;
      font-style: italic;
      line-height: 1.6;
      color: var(--pdf-ink-soft);
    }

    /* ── Module card ─────────────────────────────────────────────────── */
    .module-card {
      background: var(--pdf-surface);
      border: 1pt solid var(--pdf-rule);
      border-radius: 6pt;
      padding: 14pt 16pt;
      margin-bottom: 12pt;
      page-break-inside: avoid;
    }
    .module-card:last-child { margin-bottom: 0; }
    .module-card-label {
      font-family: 'Inter', sans-serif;
      font-size: 8pt;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.12em;
      color: var(--pdf-accent);
      margin-bottom: 6pt;
    }
    .module-card-divider {
      height: 0.5pt;
      background: var(--pdf-rule);
      margin-bottom: 10pt;
    }
    .module-card-body {
      font-family: 'Inter', sans-serif;
      font-size: 10.5pt;
      line-height: 1.65;
      color: var(--pdf-ink-soft);
      white-space: pre-wrap;
      word-wrap: break-word;
    }
    .module-card-meta {
      font-family: 'JetBrains Mono', monospace;
      font-size: 8pt;
      color: var(--pdf-ink-muted);
      margin-top: 10pt;
    }

    /* ── Hero hook ───────────────────────────────────────────────────── */
    .hero-hook {
      font-family: 'Instrument Serif', Georgia, serif;
      font-style: italic;
      font-size: 22pt;
      line-height: 1.35;
      color: var(--pdf-ink);
      margin-bottom: 20pt;
    }

    /* ── Story architecture grid ─────────────────────────────────────── */
    .arch-grid {
      display: grid;
      grid-template-columns: 1fr 1fr 1fr;
      gap: 8pt;
    }
    .arch-card {
      background: var(--pdf-surface);
      border: 1pt solid var(--pdf-rule);
      border-radius: 6pt;
      padding: 10pt 12pt;
      page-break-inside: avoid;
    }
    .arch-beat {
      font-family: 'Inter', sans-serif;
      font-size: 7.5pt;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.10em;
      color: var(--pdf-accent);
      margin-bottom: 3pt;
    }
    .arch-timing {
      font-family: 'JetBrains Mono', monospace;
      font-size: 7.5pt;
      color: var(--pdf-ink-muted);
      margin-bottom: 6pt;
    }
    .arch-content {
      font-family: 'Inter', sans-serif;
      font-size: 9.5pt;
      line-height: 1.55;
      color: var(--pdf-ink-soft);
    }

    /* ── Story script beat-card stack (v9.118.16) ─────────────────────── */
    .script-stack {
      display: flex;
      flex-direction: column;
      gap: 8pt;
    }
    .script-beat {
      background: var(--pdf-surface);
      border: 1pt solid var(--pdf-rule);
      border-radius: 6pt;
      padding: 10pt 12pt;
      page-break-inside: avoid;
    }
    .script-beat-head {
      display: flex;
      justify-content: space-between;
      align-items: baseline;
      margin-bottom: 6pt;
      gap: 10pt;
    }
    .script-beat-label {
      font-family: 'Inter', sans-serif;
      font-size: 7.5pt;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.10em;
      color: var(--pdf-accent);
    }
    .script-beat-time {
      font-family: 'JetBrains Mono', monospace;
      font-size: 7.5pt;
      color: var(--pdf-ink-muted);
    }
    .script-beat-copy {
      font-family: 'Inter', sans-serif;
      font-size: 9.5pt;
      line-height: 1.55;
      color: var(--pdf-ink-soft);
      white-space: pre-line;
    }

    /* ── Audience rows ───────────────────────────────────────────────── */
    .audience-row {
      display: flex;
      gap: 16pt;
      padding: 10pt 0;
      border-bottom: 0.5pt solid var(--pdf-rule);
    }
    .audience-row:last-child { border-bottom: none; }
    .audience-label {
      font-family: 'Inter', sans-serif;
      font-size: 8pt;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      color: var(--pdf-ink-muted);
      min-width: 80pt;
      padding-top: 1pt;
      flex-shrink: 0;
    }
    .audience-value {
      font-family: 'Inter', sans-serif;
      font-size: 10pt;
      line-height: 1.6;
      color: var(--pdf-ink-soft);
    }

    /* ── Two-column grid (thumbnails) ────────────────────────────────── */
    .two-col { display: grid; grid-template-columns: 1fr 1fr; gap: 12pt; }

    /* ── Checklist ───────────────────────────────────────────────────── */
    .checklist-item {
      display: flex;
      gap: 12pt;
      padding: 6pt 0;
      border-bottom: 0.5pt solid var(--pdf-rule);
      page-break-inside: avoid;
    }
    .checklist-item:last-child { border-bottom: none; }
    .checklist-box {
      font-size: 11pt;
      color: var(--pdf-ink-muted);
      margin-left: 20pt;
      flex-shrink: 0;
      line-height: 1.55;
    }
    .checklist-text {
      font-family: 'Inter', sans-serif;
      font-size: 10.5pt;
      line-height: 1.65;
      color: var(--pdf-ink);
    }

    /* ── Notes box ───────────────────────────────────────────────────── */
    .notes-box {
      border: 1pt dashed var(--pdf-rule-strong);
      border-radius: 6pt;
      padding: 12pt 16pt;
      min-height: 64pt;
      margin-top: 16pt;
    }
    .notes-label {
      font-family: 'Inter', sans-serif;
      font-size: 8pt;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.10em;
      color: var(--pdf-ink-muted);
    }

    /* ── Lead magnet items ───────────────────────────────────────────── */
    .lm-item {
      display: flex;
      gap: 14pt;
      padding: 12pt 0;
      border-bottom: 0.5pt solid var(--pdf-rule);
      page-break-inside: avoid;
    }
    .lm-item:last-child { border-bottom: none; }
    .lm-num {
      font-family: 'JetBrains Mono', monospace;
      font-size: 11pt;
      color: var(--pdf-accent);
      min-width: 22pt;
      flex-shrink: 0;
      line-height: 1.4;
    }
    .lm-heading {
      font-family: 'Inter', sans-serif;
      font-size: 10.5pt;
      font-weight: 600;
      color: var(--pdf-ink);
      margin-bottom: 4pt;
    }
    .lm-body {
      font-family: 'Inter', sans-serif;
      font-size: 10pt;
      line-height: 1.65;
      color: var(--pdf-ink-soft);
    }

    /* Patch AF — worksheet pieces inside a free guide */
    .lm-line { min-height: 1em; }
    .lm-gap  { height: 6pt; }
    .lm-fill { border-bottom: 0.75pt solid var(--pdf-ink-muted); height: 16pt; margin: 2pt 0; opacity: 0.6; }
    .lm-cb   { display: inline-block; width: 8pt; height: 8pt; border: 0.9pt solid var(--pdf-ink-soft); border-radius: 1.5pt; vertical-align: -1pt; margin: 0 4pt 0 2pt; }
    .lm-table { width: 100%; border-collapse: collapse; margin: 4pt 0 6pt; font-size: 9pt; }
    .lm-table th { text-align: left; font-weight: 600; color: var(--pdf-ink); border-bottom: 0.9pt solid var(--pdf-ink-soft); padding: 3pt 5pt; }
    .lm-table td { border-bottom: 0.5pt solid var(--pdf-rule); padding: 3pt 5pt; height: 15pt; vertical-align: bottom; }
    .lm-note { margin-top: 14pt; padding: 10pt 12pt; border: 0.75pt dashed var(--pdf-rule); border-radius: 4pt; font-size: 9pt; color: var(--pdf-ink-muted); line-height: 1.55; }
    .lm-note b { color: var(--pdf-ink-soft); }

    /* ── Spacers ─────────────────────────────────────────────────────── */
    .sp-8  { height: 8pt;  flex-shrink: 0; }
    .sp-12 { height: 12pt; flex-shrink: 0; }
    .sp-16 { height: 16pt; flex-shrink: 0; }
    .sp-24 { height: 24pt; flex-shrink: 0; }
  `;
}

// ─── SHARED COMPONENT HELPERS ─────────────────────────────────────────────────

function hdr(brandName, docType, pageNum, logo) {
  return `<div class="pdf-header">
    <div class="pdf-header-left">${logo ? `<img src="${logo}" alt="" style="height:14pt;width:auto;vertical-align:middle;margin-right:6pt;">` : ''}${e(brandName)}${docType ? ' · ' + e(docType) : ''}</div>
    <div class="pdf-header-right">${e(String(pageNum))}</div>
  </div>`;
}

function ftr(brandName) {
  return `<div class="pdf-footer">
    <span>Built with SAM · samforcreators.com</span>
    ${brandName ? `<span>${e(brandName)}</span>` : '<span></span>'}
  </div>`;
}

function sLabel(text) {
  return `<div class="section-label">${e(text)}</div><div class="section-label-rule"></div>`;
}

function card(label, body, meta) {
  if (!body && !label) return '';
  return `<div class="module-card">
    ${label ? `<div class="module-card-label">${e(label)}</div><div class="module-card-divider"></div>` : ''}
    ${body  ? `<div class="module-card-body">${e(body)}</div>` : ''}
    ${meta  ? `<div class="module-card-meta">${String(meta).split('\n').filter(Boolean).map(l => `<div>${e(l)}</div>`).join('')}</div>` : ''}
  </div>`;
}

function callout(text) {
  if (!text) return '';
  return `<div class="callout-block"><p>${e(text)}</p></div>`;
}

// ─── Patch AF — FREE GUIDE BODIES ─────────────────────────────────────────────
// The writer's line breaks are kept. A line with "|" columns becomes a table row (rows of only
// blanks become empty fill-in rows), "[ ]" / ☐ become printable boxes, a line of underscores is a
// write-on line. Long guides are split across pages by estimated height, continuing an item if needed.
const LM_CHARS = 80;          // characters per printed line in the body column
const LM_PAGE = 42;           // printed lines that fit on an interior page
const CB_RE = /\[\s?\]|☐|□|❑|◻|▢/g;
function lmBlocks(body) {
  const lines = String(body || '').replace(/\r/g, '').split('\n').map(l => l.replace(/\s+$/, ''));
  const out = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) { if (out.length && out[out.length - 1].t !== 'gap') out.push({ t: 'gap', w: 0.4 }); continue; }
    if (/\|/.test(line) && line.split('|').length >= 3 || /^\|.*\|$/.test(line)) {
      let cells = line.split('|').map(c => c.trim());
      if (cells.length && cells[0] === '') cells.shift();
      if (cells.length && cells[cells.length - 1] === '') cells.pop();
      const blank = cells.every(c => /^[_\-–—\s.:$]*$/.test(c));
      out.push({ t: 'row', cells: blank ? cells.map(() => '') : cells, blank, w: 1.4 });
      continue;
    }
    if (/^[_\s.]{6,}$/.test(line)) { out.push({ t: 'fill', w: 1.3 }); continue; }
    out.push({ t: 'text', s: line, w: Math.max(1, Math.ceil(line.length / LM_CHARS)) });
  }
  while (out.length && out[out.length - 1].t === 'gap') out.pop();
  return out;
}
function lmInline(s) { return e(s).replace(CB_RE, '<span class="lm-cb"></span>'); }
function lmBlocksHTML(blocks) {
  let html = '', table = null;
  const flush = () => {
    if (!table) return;
    const head = !table[0].blank && table.length > 1 ? table.shift() : null;
    const n = Math.max(...(head ? [head] : []).concat(table).map(r => r.cells.length), 1);
    const cells = (r, tag) => Array.from({ length: n }, (_, i) => `<${tag}>${lmInline(r.cells[i] || '')}</${tag}>`).join('');
    html += `<table class="lm-table">${head ? `<tr>${cells(head, 'th')}</tr>` : ''}${table.map(r => `<tr>${cells(r, 'td')}</tr>`).join('')}</table>`;
    table = null;
  };
  for (const b of blocks) {
    if (b.t === 'row') { (table = table || []).push(b); continue; }
    flush();
    if (b.t === 'gap') html += '<div class="lm-gap"></div>';
    else if (b.t === 'fill') html += '<div class="lm-fill"></div>';
    else html += `<div class="lm-line">${lmInline(b.s)}</div>`;
  }
  flush();
  return html;
}
function lmItemHTML(num, heading, blocks) {
  return `<div class="lm-item">
      <div class="lm-num">${String(num).padStart(2, '0')}</div>
      <div style="flex:1;min-width:0;">
        ${heading ? `<div class="lm-heading">${e(heading)}</div>` : ''}
        ${blocks.length ? `<div class="lm-body">${lmBlocksHTML(blocks)}</div>` : ''}
      </div>
    </div>`;
}
// Returns an array of pages; each page is the HTML of the items on it.
function paginateGuide(items, firstPageUsed, lastExtra) {
  const pages = [[]]; let used = firstPageUsed;
  const room = () => LM_PAGE - used;
  items.forEach((item, idx) => {
    const blocks = lmBlocks(item.body);
    const head = item.heading ? 1.6 + Math.ceil(String(item.heading).length / LM_CHARS) - 1 : 0;
    const total = head + 1.5 + blocks.reduce((a, b) => a + b.w, 0);
    if (total <= room()) { pages[pages.length - 1].push(lmItemHTML(idx + 1, item.heading, blocks)); used += total; return; }
    if (total <= LM_PAGE && pages[pages.length - 1].length) { pages.push([lmItemHTML(idx + 1, item.heading, blocks)]); used = total; return; }
    // too tall for one page: continue it across pages
    let rest = blocks.slice(), first = true;
    if (room() < 8 && pages[pages.length - 1].length) { pages.push([]); used = 0; }
    while (rest.length || first) {
      const cap = room() - (first ? head : 1.6) - 1.5;
      const chunk = []; let w = 0;
      while (rest.length && (w + rest[0].w <= cap || !chunk.length)) { w += rest[0].w; chunk.push(rest.shift()); }
      pages[pages.length - 1].push(lmItemHTML(idx + 1, first ? item.heading : (item.heading ? item.heading + ' (continued)' : ''), chunk));
      used += w + (first ? head : 1.6) + 1.5;
      first = false;
      if (rest.length) { pages.push([]); used = 0; }
    }
  });
  if (lastExtra && used + lastExtra > LM_PAGE && pages[pages.length - 1].length) pages.push([]);
  return pages;
}
// Patch AF — internal story-type keys never reach the reader.
const STORY_TYPE_WORDS = { mistake_lesson: 'a mistake-and-lesson story', transformation: 'a transformation story', demo_proof: 'a show-and-prove story',
  origin: 'an origin story', behind_the_scenes: 'a behind-the-scenes story', moment_reflection: 'a small moment with a big meaning' };
function plainStoryTypes(t) {
  return String(t || '').replace(/\b(?:an?\s+)?(mistake_lesson|demo_proof|behind_the_scenes|moment_reflection)\b/gi, (m, k) => STORY_TYPE_WORDS[k.toLowerCase()]);
}

// ─── PLAYBOOK BUILDER ─────────────────────────────────────────────────────────

function buildPlaybookHTML(pb, brand) {
  // Fallback order: wizard brandName → brain identity.name → user.name → 'Your Brand'
  const brandName = brand.brandName
    || (brand.samContext && (() => { try { return JSON.parse(brand.samContext).identity && JSON.parse(brand.samContext).identity.name; } catch(e) { return null; } })())
    || brand.userName
    || 'SAM for Creators';
  // Patch AC — only accept a small, well-formed image data URL for the logo.
  const brandLogo = (typeof brand.brandLogo === 'string'
    && /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(brand.brandLogo)
    && brand.brandLogo.length < 300000) ? brand.brandLogo : null;
  const brandColor  = brand.brandColor  || '#20808D';
  const brandHandle = brand.brandHandle || '';
  const date        = brand.date        || new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
  const docType     = 'Story Engine Playbook';
  const initial     = brandName.charAt(0).toUpperCase();

  const pages = [];
  // Patch U.6 — page number = position in the document, so skipped sections never leave gaps.
  const pn = () => String(pages.length + 1).padStart(2, '0');

  // ── 01 Cover ───────────────────────────────────────────────────────────────
  const coverTitle = pb.hook || pb.lead_magnet?.title || 'Your Story, Engineered.';
  if (pb.diagnosis) pb.diagnosis = plainStoryTypes(pb.diagnosis); // Patch AF
  const coverSub   = pb.diagnosis ? pb.diagnosis.split('.')[0] + '.' : '';

  pages.push(`<div class="pdf-page pdf-page--cover">
    <div class="cover-brand">
      ${brandLogo
        ? `<img src="${brandLogo}" alt="" style="height:40pt;width:auto;max-width:120pt;object-fit:contain;border-radius:4pt;">`
        : `<div class="brand-initial" style="background:${e(brandColor)}">${e(initial)}</div>`}
      <div>
        <span class="brand-name">${e(brandName)}</span>
        ${brandHandle ? `<span class="brand-handle">${e(brandHandle)}</span>` : ''}
      </div>
    </div>
    <div class="cover-rule"></div>
    <div class="cover-doc-label">${e(docType)}</div>
    <h1 class="cover-title">${e(coverTitle)}</h1>
    ${coverSub ? `<p class="cover-subtitle">${e(coverSub)}</p>` : ''}
    <div class="cover-dateline">${e(date)} · BUILT BY SAM</div>
    <div class="cover-dateline-rule"></div>
    <div style="flex:1"></div>
    ${ftr(brandName)}
  </div>`);

  // ── 02 Story Diagnosis ─────────────────────────────────────────────────────
  // Patch U.6 — gaps: details the story needs that the creator didn't give.
  const gapsList = (Array.isArray(pb.gaps) ? pb.gaps : []).filter(g => typeof g === 'string' && g.trim());
  // Patch X.2 — story type and the 5-second moment.
  const _typeLabels = { mistake_lesson: 'Mistake → lesson', transformation: 'Transformation', demo_proof: 'Demo / proof',
    origin: 'Origin story', behind_the_scenes: 'Behind the scenes', moment_reflection: 'Small moment, big meaning' };
  const shapeLines = [];
  // Patch BT — the 5-line story (Setup → Desire → Conflict → Change → Result) in the PDF too.
  const _fl = pb.five_lines && typeof pb.five_lines === 'object' ? pb.five_lines : null;
  const fiveLines = _fl ? [['Setup', 'setup'], ['Desire', 'desire'], ['Conflict', 'conflict'], ['Change', 'change'], ['Result', 'result']]
    .filter(([, k]) => String(_fl[k] || '').trim()).map(([L, k]) => L + ': ' + String(_fl[k]).trim()) : [];
  if (_typeLabels[pb.story_type]) shapeLines.push('Type: ' + _typeLabels[pb.story_type]);
  if (pb.five_second_moment && !/^not found/i.test(pb.five_second_moment)) shapeLines.push('The moment: “' + pb.five_second_moment + '”');
  if (pb.diagnosis) {
    pages.push(`<div class="pdf-page pdf-page--interior">
      ${hdr(brandName, docType, pn(), brandLogo)}
      <div class="section-body">
        ${sLabel('Story Diagnosis')}
        <h2 class="section-title">${e(pb.diagnosis)}</h2>
        ${pb.diagnosis_why ? `<p class="body-copy">${e(pb.diagnosis_why)}</p>` : ''}
        ${fiveLines.length ? `<div class="sp-16"></div>${card('Your Story in 5 Lines', fiveLines.join('\n'), null)}` : ''}
        ${shapeLines.length ? `<div class="sp-16"></div>${card('Story Shape', shapeLines.join('\n'), null)}` : ''}
        ${gapsList.length ? `<div class="sp-16"></div>${card('Make It Stronger', gapsList.map(g => '• ' + g).join('\n'), null)}` : ''}
      </div>
      ${ftr(brandName)}
    </div>`);
  }

  // ── 03 Story Architecture ──────────────────────────────────────────────────
  const arch = pb.story_architecture || {};
  // Patch W.3 — use the script's scaled beat timings when available.
  const _sb = Array.isArray(pb.script_beats) ? pb.script_beats : [];
  const _t = (key, fb) => { const b = _sb.find(x => x && x.key === key); return (b && b.timing) ? b.timing : fb; };
  const beats = [
    { label: 'Opening',     timing: _t('opening', '0–3s'),     content: arch.opening },
    { label: 'Setup',       timing: _t('setup',   '3–15s'),    content: arch.setup   },
    { label: 'The Risk',    timing: _t('risk',    '15–30s'),   content: arch.risk    },
    { label: 'The Turn',    timing: _t('turn',    '30–50s'),   content: arch.turn    },
    { label: 'The Payoff',  timing: _t('payoff',  '50–70s'),   content: arch.payoff  },
    { label: 'Your Call',   timing: _t('cta',     'Final 5s'), content: arch.cta     },
  ].filter(b => b.content);

  if (beats.length) {
    const beatCards = beats.map(b => `<div class="arch-card">
      <div class="arch-beat">${e(b.label)}</div>
      <div class="arch-timing">${e(b.timing)}</div>
      <div class="arch-content">${e(b.content)}</div>
    </div>`).join('');

    pages.push(`<div class="pdf-page pdf-page--interior">
      ${hdr(brandName, docType, pn(), brandLogo)}
      <div class="section-body">
        ${sLabel('Story Architecture')}
        <div class="arch-grid">${beatCards}</div>
      </div>
      ${ftr(brandName)}
    </div>`);
  }

  // ── Formula map (Patch AL) — step → exact line → where it came from ───────
  const fmap = (Array.isArray(pb.formula_map) ? pb.formula_map : []).filter(m => m && m.step);
  if (fmap.length) {
    const mark = { used: ['✓ Used', brandColor], fixed: ['✎ Fixed by SAM', '#B7791F'], edited: ['✎ Edited', '#B7791F'], missing: ['✕ Missing', '#C0392B'], sam: ["✎ SAM's words", '#B7791F'], misplaced: ['⚠ Wrong beat', '#B7791F'], open: ['⚠ Still open', '#C0392B'] };
    const rows = fmap.map(m => { const k = mark[m.status] || mark.used; return `<tr>
      <td style="vertical-align:top;padding:4pt 10pt 4pt 0;border-top:0.5pt solid #ddd;width:92pt;">
        <div style="font-weight:700;font-size:10pt;">${e(m.step)}</div>
        <div style="font-size:8pt;color:#888;">${e(m.beat || '')}</div>
        <div style="font-size:8pt;font-weight:700;color:${k[1]};margin-top:2pt;">${k[0]}</div></td>
      <td style="vertical-align:top;padding:4pt 0;border-top:0.5pt solid #ddd;font-size:9pt;line-height:1.35;">
        ${m.line ? `<div>${m.plain ? e(m.line) : '“' + e(m.line) + '”'}</div>` : ''}
        ${m.from ? `<div style="font-size:7.5pt;color:#666;margin-top:1pt;">${e(String(m.from).length > 170 ? String(m.from).slice(0, 167) + '…' : m.from)}</div>` : ''}
        ${m.ask ? `<div style="font-size:8.5pt;margin-top:3pt;"><strong>SAM needs:</strong> ${e(m.ask)}</div>` : ''}</td></tr>`; }).join('');
    pages.push(`<div class="pdf-page pdf-page--interior">
      ${hdr(brandName, docType, pn(), brandLogo)}
      <div class="section-body">
        ${sLabel('How SAM Used the Formula')}
        ${pb.script_engine ? `<p style="font-size:8.5pt;margin:0 0 8pt;color:${pb.script_engine === 'fallback' ? '#C0392B' : '#666'};">${pb.script_engine === 'fallback' ? '⚠ Story-sheet writer failed — backup writer used.' + (pb.script_engine_note ? ' Reason: ' + e(pb.script_engine_note) : '') : '✓ Written by the story-sheet writer (' + e(String(pb.script_engine).replace(/^sheet-v1 · /, '')) + ')' + (pb.script_engine_note ? ' · ⚠ Stronger model skipped — ' + e(String(pb.script_engine_note).replace(/^Retried after: /, '').slice(0, 160)) : '')}</p>` : ''}
        <table style="width:100%;border-collapse:collapse;">${rows}</table>
      </div>
      ${ftr(brandName)}
    </div>`);
  }

  // ── 04 Hook ────────────────────────────────────────────────────────────────
  if (pb.hook) {
    pages.push(`<div class="pdf-page pdf-page--interior">
      ${hdr(brandName, docType, pn(), brandLogo)}
      <div class="section-body">
        ${sLabel('Your Hook')}
        <div class="hero-hook">${e(pb.hook)}</div>
        ${pb.hook_pattern ? callout('Pattern: ' + pb.hook_pattern.name + '. ' + pb.hook_pattern.why) : (pb.hook_why ? callout(pb.hook_why) : '')}
        ${(Array.isArray(pb.alt_hooks) && pb.alt_hooks.length) ? `<div class="sp-16"></div>${card('Other Hooks', pb.alt_hooks.map(a => a.pattern + ': ' + a.hook).join('\n\n'), null)}` : ''}
      </div>
      ${ftr(brandName)}
    </div>`);
  }

  // ── 05 Full Script ─────────────────────────────────────────────────────────
  const script = pb.full_script || pb.narration_script;
  const scriptBeats = Array.isArray(pb.script_beats) ? pb.script_beats : [];
  if (script || scriptBeats.length) {
    let scriptBody;
    if (scriptBeats.length > 0) {
      scriptBody = `<div class="script-stack">${scriptBeats.map(b => `
        <div class="script-beat">
          <div class="script-beat-head">
            <span class="script-beat-label">${e(b.label)}</span>
            <span class="script-beat-time">${e(b.timing)}</span>
          </div>
          <div class="script-beat-copy">${e(b.content)}</div>
        </div>
      `).join('')}</div>`;
    } else {
      scriptBody = `<p class="body-copy">${e(script)}</p>`;
    }
    pages.push(`<div class="pdf-page pdf-page--interior">
      ${hdr(brandName, docType, pn(), brandLogo)}
      <div class="section-body">
        ${sLabel('Full Script')}
        ${(pb.is_draft || /^not found/i.test(String(pb.five_second_moment || ''))) ? callout('Draft — this story is missing its moment. Answer SAM\'s questions or add that moment, and SAM will rebuild the script around it.') : ''}
        ${scriptBody}
        ${pb.pacing_note ? callout('Pacing: ' + pb.pacing_note) : ''}
        ${(Array.isArray(pb.chapters) && pb.chapters.length) ? callout('YouTube chapters:\n' + pb.chapters.join('\n')) : ''}
      </div>
      ${ftr(brandName)}
    </div>`);
  }

  // ── Shot List (Patch U.6 — b_roll was generated every run but never printed) ──
  const shots = (Array.isArray(pb.b_roll) ? pb.b_roll : String(pb.b_roll || '').split('\n'))
    .map(s => (typeof s === 'string' ? s.trim() : '')).filter(Boolean);
  if (shots.length) {
    const shotItems = shots.map((shot, idx) => `<div class="lm-item">
      <div class="lm-num">${String(idx + 1).padStart(2, '0')}</div>
      <div><div class="lm-body">${e(shot)}</div></div>
    </div>`).join('');
    pages.push(`<div class="pdf-page pdf-page--interior">
      ${hdr(brandName, docType, pn(), brandLogo)}
      <div class="section-body">
        ${sLabel('Shot List')}
        ${shotItems}
      </div>
      ${ftr(brandName)}
    </div>`);
  }

  // ── 06 Platform Strategy ───────────────────────────────────────────────────
  const platforms = (pb.platform_strategies || []).filter(p => p && (p.strategy || p.caption));
  if (platforms.length) {
    const platformCards = platforms.map(p => {
      // Patch AB.1 — hook line + 3 hashtags; Shorts shows one combined 100-character line.
      const l = p.limits || {};
      const f = n => Number(n || 0).toLocaleString('en-US');
      const counts = l.max ? (l.combined ? `Hook + hashtags ${f(l.used)}/${f(l.max)}` : `${f(l.used)} chars${l.visible && l.used <= l.visible ? ' — fits before "more"' : ''}`) + ` · ${l.tags} hashtags` : '';
      const post = l.combined ? [p.caption, p.hashtags].filter(Boolean).join(' ') : p.caption;
      const body = [p.strategy, post, p.description ? 'OPTIONAL DESCRIPTION: ' + p.description : ''].filter(Boolean).join('\n\n');
      return card(p.platform, body, [l.combined ? '' : p.hashtags, counts].filter(Boolean).join('\n') || null);
    }).join('');

    pages.push(`<div class="pdf-page pdf-page--interior">
      ${hdr(brandName, docType, pn(), brandLogo)}
      <div class="section-body">
        ${sLabel('Platform Strategy')}
        ${platformCards}
      </div>
      ${ftr(brandName)}
    </div>`);
  }

  // ── 07 Audience Profile ────────────────────────────────────────────────────
  const aud = pb.audience_profile || {};
  const audFields = [
    { label: 'Who',          value: aud.who            },
    { label: 'Pain Points',  value: aud.pain_points    },
    { label: 'Secret Want',  value: aud.secret_want    },
    { label: 'Where',        value: aud.where          },
    { label: 'Hooks Them',   value: aud.what_hooks_them},
    { label: 'Loses Them',   value: aud.what_loses_them},
    { label: 'Voice',        value: aud.voice          },
  ].filter(f => f.value);

  if (audFields.length) {
    const rows = audFields.map(f => `<div class="audience-row">
      <div class="audience-label">${e(f.label)}</div>
      <div class="audience-value">${e(f.value)}</div>
    </div>`).join('');

    pages.push(`<div class="pdf-page pdf-page--interior">
      ${hdr(brandName, docType, pn(), brandLogo)}
      <div class="section-body">
        ${sLabel('Audience Profile')}
        ${rows}
        ${aud.why ? `<div class="sp-16"></div>${callout(aud.why)}` : ''}
      </div>
      ${ftr(brandName)}
    </div>`);
  }

  // ── 08 Thumbnail Strategy ──────────────────────────────────────────────────
  const thumb = pb.thumbnail_strategy || {};
  if (thumb.headline_safe || thumb.headline_bold) {
    const safeBody = [thumb.headline_safe, thumb.subtext_safe].filter(Boolean).join('\n');
    const boldBody = [thumb.headline_bold, thumb.subtext_bold].filter(Boolean).join('\n');

    pages.push(`<div class="pdf-page pdf-page--interior">
      ${hdr(brandName, docType, pn(), brandLogo)}
      <div class="section-body">
        ${sLabel('Thumbnail Strategy')}
        <div class="two-col">
          ${safeBody ? card('Conservative', safeBody, null) : ''}
          ${boldBody ? card('Bold', boldBody, null) : ''}
        </div>
        ${thumb.layout_direction ? `<div class="sp-12"></div>${callout('Layout: ' + thumb.layout_direction)}` : ''}
      </div>
      ${ftr(brandName)}
    </div>`);
  }

  // ── 09 Lead Magnet ─────────────────────────────────────────────────────────
  const lm = pb.lead_magnet || {};
  const lmItems = (lm.items || []).filter(i => i && (i.heading || i.body));
  if (lm.title || lmItems.length) {
    // Patch AF — pages by estimated height (worksheets run long); the guide shows only what the
    // audience reads. Why it works + the comment to post are notes for the creator, clearly marked.
    const titleLines = lm.title ? 3 + Math.ceil(String(lm.title).length / 45) * 1.6 : 0;
    const introLines = lm.intro ? 2 + Math.ceil(String(lm.intro).length / LM_CHARS) : 0;
    const noteText = [lm.why ? `<b>Why it works for your audience:</b> ${e(lm.why)}` : '', lm.comment_response ? `<b>Comment to post with it:</b> ${e(lm.comment_response)}` : ''].filter(Boolean).join('<br>');
    const noteLines = noteText ? 4 + Math.ceil(noteText.length / 95) : 0;
    const guidePages = paginateGuide(lmItems, titleLines + introLines, noteLines);
    guidePages.forEach((items, gi) => {
      const first = gi === 0, last = gi === guidePages.length - 1;
      pages.push(`<div class="pdf-page pdf-page--interior">
      ${hdr(brandName, docType, pn(), brandLogo)}
      <div class="section-body">
        ${sLabel(first ? 'Free Resource' : 'Free Resource (continued)')}
        ${first && lm.title ? `<h2 class="section-title">${e(lm.title)}</h2>` : ''}
        ${first && lm.intro ? `<p class="body-copy" style="margin-bottom:10pt;">${e(lm.intro)}</p>` : ''}
        ${items.join('')}
        ${last && noteText ? `<div class="lm-note"><b>Notes for you — not part of the guide</b><br>${noteText}</div>` : ''}
      </div>
      ${ftr(brandName)}
    </div>`);
    });
  }

  // ── 10 Focus Directive ─────────────────────────────────────────────────────
  if (pb.focus_directive) {
    pages.push(`<div class="pdf-page pdf-page--interior">
      ${hdr(brandName, docType, pn(), brandLogo)}
      <div class="section-body">
        ${sLabel('Focus Directive')}
        <h2 class="section-title">Your next move.</h2>
        <p class="body-copy">${e(pb.focus_directive)}</p>
        <div class="sp-24"></div>
        <div class="notes-box"><div class="notes-label">Your notes</div></div>
      </div>
      ${ftr(brandName)}
    </div>`);
  }

  // ── Next Steps Appendix ───────────────────────────────────────────────────
  const nextToolData = pb.nextToolData || null;
  if (nextToolData && nextToolData.length > 0) {
    const cards = nextToolData.map(item => `
      <div class="module-card" style="margin-bottom:12pt;page-break-inside:avoid;">
        ${item.label ? `<div class="module-label">${e(item.label)}</div><div class="module-rule"></div>` : ''}
        <div class="body-copy" style="white-space:pre-line;">${e(item.body)}</div>
      </div>`).join('');

    pages.push(`<div class="pdf-page pdf-page--interior">
      ${hdr(brandName, docType, String(pages.length + 1).padStart(2,'0'), brandLogo)}
      <div class="section-body">
        <div class="meta-label" style="color:#8B3A2F;">Appendix A</div>
        <div class="section-rule"></div>
        <h2 class="section-title">What SAM recommends you create next.</h2>
        <p class="body-copy" style="margin-bottom:20pt;color:#4A4640;">Based on your session, here are the next pieces SAM suggests building — ready to execute.</p>
        ${cards}
      </div>
      ${ftr(brandName)}
    </div>`);
  }

  return wrap(`SAM · ${e(brandName)} · ${e(docType)}`, brandColor, pages.join('\n'));
}

// ─── LEAD MAGNET BUILDER ──────────────────────────────────────────────────────

function buildLeadMagnetHTML(lm, brand) {
  // Fallback order: wizard brandName → brain identity.name → user.name → 'Your Brand'
  const brandName = brand.brandName
    || (brand.samContext && (() => { try { return JSON.parse(brand.samContext).identity && JSON.parse(brand.samContext).identity.name; } catch(e) { return null; } })())
    || brand.userName
    || 'SAM for Creators';
  // Patch AC — only accept a small, well-formed image data URL for the logo.
  const brandLogo = (typeof brand.brandLogo === 'string'
    && /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(brand.brandLogo)
    && brand.brandLogo.length < 300000) ? brand.brandLogo : null;
  const brandColor  = brand.brandColor  || '#20808D';
  const brandHandle = brand.brandHandle || '';
  const date        = brand.date        || new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
  const initial     = brandName.charAt(0).toUpperCase();
  const docType     = 'Lead Magnet';

  const pages = [];

  // ── Cover ──────────────────────────────────────────────────────────────────
  pages.push(`<div class="pdf-page pdf-page--cover">
    <div class="cover-brand">
      ${brandLogo
        ? `<img src="${brandLogo}" alt="" style="height:40pt;width:auto;max-width:120pt;object-fit:contain;border-radius:4pt;">`
        : `<div class="brand-initial" style="background:${e(brandColor)}">${e(initial)}</div>`}
      <div>
        <span class="brand-name">${e(brandName)}</span>
        ${brandHandle ? `<span class="brand-handle">${e(brandHandle)}</span>` : ''}
      </div>
    </div>
    <div class="cover-rule"></div>
    <div class="cover-doc-label">Free Resource</div>
    <h1 class="cover-title">${e(lm.title || 'Your Free Resource')}</h1>
    ${lm.intro ? `<p class="cover-subtitle">${e(lm.intro)}</p>` : ''}
    <div class="cover-dateline">${e(date)} · BUILT BY SAM</div>
    <div class="cover-dateline-rule"></div>
    <div style="flex:1"></div>
    ${ftr(brandName)}
  </div>`);

  // ── Content items (Patch AF) — only what the audience reads: no "why it works", no comment to post.
  const items = (lm.items || []).filter(i => i && (i.heading || i.body));
  if (items.length) {
    const guidePages = paginateGuide(items, 0, 0);
    guidePages.forEach((pageItems, gi) => {
      pages.push(`<div class="pdf-page pdf-page--interior">
      ${hdr(brandName, docType, String(gi + 2).padStart(2, '0'), brandLogo)}
      <div class="section-body">
        ${sLabel(gi === 0 ? "What's Inside" : "What's Inside (continued)")}
        ${pageItems.join('')}
      </div>
      ${ftr(brandName)}
    </div>`);
    });
  }

  return wrap(`SAM · ${e(brandName)} · Lead Magnet`, brandColor, pages.join('\n'));
}

// ─── HTML WRAPPER ─────────────────────────────────────────────────────────────

function wrap(title, brandColor, pagesHTML) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8"/>
  <title>${e(title)}</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Instrument+Serif:ital@0;1&family=Inter:ital,wght@0,400;0,600;1,400&family=JetBrains+Mono:wght@400&display=swap" rel="stylesheet">
  <style>${sharedCSS(brandColor)}</style>
</head>
<body>
${pagesHTML}
</body>
</html>`;
}

// ─── HELPERS ──────────────────────────────────────────────────────────────────

// Patch AD — the PDF fonts have no arrow glyphs (they printed as blank gaps), so arrows become dashes.
function e(value) { return escapeHtml(String(value == null ? '' : value).replace(/\s*[→⟶➔➜⇒]\s*/g, ' — ')); }

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
