
(function () {
  const form = document.getElementById('search-form');
  const button = document.getElementById('submit');
  const errorEl = document.getElementById('form-error');
  const results = document.getElementById('results');

  const original = results.innerHTML;
  const counter = document.querySelector('#counter');
  const panel = document.querySelector('#match-panel');
  const policies = document.querySelector('#policies');
  const dialog = document.querySelector('dialog');
  const body = dialog.querySelector('.policy-body');
  let activeSearch;
  button.disabled = false;
  function countSkills() {
    counter.textContent = form.elements.skills.value.length.toLocaleString('en-US') + ' / 4,000';
  }
  form.elements.skills.addEventListener('input', countSkills);
  countSkills();

  // Cookie choice. MatchDesk has no optional cookies today, so both answers keep the site
  // working the same way. If you add analytics or ads later, load them only when
  // window.matchdeskConsent() returns 'accepted'.
  const CONSENT_KEY = 'matchdesk-cookie-choice';
  const banner = document.getElementById('cookie-banner');
  function storedChoice() {
    try {
      const saved = JSON.parse(localStorage.getItem(CONSENT_KEY) || 'null');
      const fresh = saved && Date.now() - Date.parse(saved.date) < 365 * 86400000;
      return fresh && (saved.choice === 'accepted' || saved.choice === 'declined') ? saved.choice : null;
    } catch (e) {
      return null;
    }
  }
  function showBanner() {
    banner.hidden = false;
    document.body.classList.add('has-banner');
  }
  banner.addEventListener('click', (event) => {
    const choice = event.target.closest('[data-consent]');
    if (!choice) return;
    try {
      localStorage.setItem(CONSENT_KEY, JSON.stringify({ choice: choice.dataset.consent, date: new Date().toISOString() }));
    } catch (e) { /* Storage blocked: the banner will ask again next visit. */ }
    banner.hidden = true;
    document.body.classList.remove('has-banner');
  });
  document.getElementById('cookie-settings').addEventListener('click', () => {
    showBanner();
    banner.querySelector('[data-consent]').focus();
  });
  window.matchdeskConsent = storedChoice;
  if (!storedChoice()) showBanner();

  // Fill from a résumé. The file is read here in the browser and never uploaded.
  // Only the cleaned text placed in the Skills box is sent when someone searches.
  const resumeInput = document.getElementById('resume');
  const resumeStatus = document.getElementById('resume-status');
  const SKILLS_LIMIT = 4000;
  let pdfjsReady = null;

  document.getElementById('resume-button').addEventListener('click', () => resumeInput.click());

  resumeInput.addEventListener('change', async () => {
    const file = resumeInput.files && resumeInput.files[0];
    resumeInput.value = '';
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) {
      resumeStatus.textContent = 'That file is larger than 5 MB. Try a smaller file.';
      return;
    }
    resumeStatus.textContent = 'Reading your résumé…';
    try {
      const { text, removed, shortened } = cleanResume(await readResume(file));
      if (!text) {
        resumeStatus.textContent = 'No text was found in that file. If it’s a scanned image, type your skills instead.';
        return;
      }
      form.elements.skills.value = text;
      countSkills();
      resumeStatus.textContent = 'Added your résumé text' +
        (removed ? `, with ${removed} ${removed === 1 ? 'line' : 'lines'} of contact details removed` : '') +
        (shortened ? ', shortened to fit' : '') +
        '. Review it and remove anything else personal before searching.';
      form.elements.skills.focus();
    } catch (err) {
      resumeStatus.textContent = (err && err.userMessage) || 'That file couldn’t be read. Try a PDF, Word (.docx) or text file.';
    }
  });

  function fileError(message) {
    const err = new Error(message);
    err.userMessage = message;
    return err;
  }

  async function readResume(file) {
    const name = file.name.toLowerCase();
    if (name.endsWith('.txt') || file.type === 'text/plain') return file.text();
    if (name.endsWith('.docx')) return docxText(await file.arrayBuffer());
    if (name.endsWith('.pdf') || file.type === 'application/pdf') return pdfText(await file.arrayBuffer());
    throw fileError('Use a PDF, Word (.docx) or text file. Save older .doc files as .docx or PDF first.');
  }

  async function pdfText(buffer) {
    pdfjsReady = pdfjsReady || import('/assets/pdf.min.mjs');
    const pdfjs = await pdfjsReady;
    pdfjs.GlobalWorkerOptions.workerSrc = '/assets/pdf.worker.min.mjs';
    const loading = pdfjs.getDocument({ data: new Uint8Array(buffer), isEvalSupported: false });
    const pages = [];
    try {
      const doc = await loading.promise;
      for (let n = 1; n <= Math.min(doc.numPages, 10); n++) {
        const content = await (await doc.getPage(n)).getTextContent();
        let line = '';
        const lines = [];
        for (const item of content.items) {
          if (typeof item.str !== 'string') continue;
          line += item.str;
          if (item.hasEOL) { lines.push(line); line = ''; }
        }
        if (line) lines.push(line);
        pages.push(lines.join('\n'));
      }
    } finally {
      loading.destroy();
    }
    return pages.join('\n');
  }

  // A .docx file is a zip archive. Find word/document.xml inside it and read its text.
  async function docxText(buffer) {
    const bytes = new Uint8Array(buffer);
    const view = new DataView(buffer);
    const unreadable = () => fileError('That Word file couldn’t be read. Try saving it as a PDF.');
    let end = -1;
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
      if (view.getUint32(i, true) === 0x06054b50) { end = i; break; }
    }
    if (end < 0) throw unreadable();
    const count = view.getUint16(end + 10, true);
    let p = view.getUint32(end + 16, true);
    for (let e = 0; e < count && p + 46 <= bytes.length; e++) {
      if (view.getUint32(p, true) !== 0x02014b50) break;
      const method = view.getUint16(p + 10, true);
      const size = view.getUint32(p + 20, true);
      const nameLength = view.getUint16(p + 28, true);
      const extraLength = view.getUint16(p + 30, true);
      const commentLength = view.getUint16(p + 32, true);
      const local = view.getUint32(p + 42, true);
      const name = new TextDecoder().decode(bytes.subarray(p + 46, p + 46 + nameLength));
      if (name === 'word/document.xml') {
        const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
        const data = bytes.subarray(start, start + size);
        let xml;
        if (method === 0) xml = new TextDecoder().decode(data);
        else if (method === 8 && typeof DecompressionStream === 'function') {
          xml = await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).text();
        } else throw unreadable();
        return wordXmlText(xml);
      }
      p += 46 + nameLength + extraLength + commentLength;
    }
    throw unreadable();
  }

  function wordXmlText(xml) {
    const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    const lines = [];
    for (const paragraph of doc.getElementsByTagNameNS(W, 'p')) {
      let line = '';
      for (const node of paragraph.getElementsByTagNameNS(W, '*')) {
        if (node.localName === 't') line += node.textContent;
        else if (node.localName === 'tab') line += ' ';
        else if (node.localName === 'br') line += '\n';
      }
      lines.push(line);
    }
    return lines.join('\n');
  }

  // Removes lines with common contact details, plus a name on the first line.
  const CONTACT_LINE = [
    /[^\s@]+@[^\s@]+\.[a-z]{2,}/i,
    /(\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/,
    /\b\d{3}-\d{2}-\d{4}\b/,
    /\bhttps?:\/\/\S+|\bwww\.\S+|linkedin\.com|github\.com\//i,
    /\b\d{1,6}\s+(?:[A-Za-z0-9.'’-]+\s+){0,4}(?:st|street|ave|avenue|rd|road|blvd|boulevard|dr|drive|ln|lane|way|ct|court|pl|place|pkwy|parkway|cir|circle|hwy|highway|ter|terrace)\b\.?/i,
    /\b[A-Z]{2},?\s+\d{5}(?:-\d{4})?\b/
  ];
  const SECTION_WORDS = /summary|experience|education|skills|profile|objective|r[ée]sum[ée]|curriculum|work|history|contact/i;

  const NAME_LINE = /^[A-Z][A-Za-z'’.-]+(?:\s+[A-Z][A-Za-z'’.-]+){1,3}$/;
  const looksLikeName = (line) => NAME_LINE.test(line) && !SECTION_WORDS.test(line);

  function cleanResume(raw) {
    let lines = String(raw || '').replace(/\r/g, '').split('\n')
      .map((l) => l.replace(/[\t\u00a0]+/g, ' ').replace(/ {2,}/g, ' ').trim());
    const drop = new Set();
    const first = lines.findIndex(Boolean);
    if (first >= 0 && looksLikeName(lines[first])) drop.add(first);
    lines.forEach((line, i) => {
      if (line && CONTACT_LINE.some((re) => re.test(line))) drop.add(i);
    });
    // A name usually sits right next to the contact details, so check the lines around them.
    for (const i of [...drop]) {
      for (const step of [-1, 1]) {
        let j = i + step;
        while (j >= 0 && j < lines.length && !lines[j]) j += step;
        if (j >= 0 && j < lines.length && looksLikeName(lines[j])) drop.add(j);
      }
    }
    // Also blank out the same name wherever else it appears, like "(Jane Doe, 2025)".
    const names = [...drop].map((i) => lines[i]).filter(looksLikeName);
    const removed = drop.size;
    lines = lines.filter((_, i) => !drop.has(i)).map((line) => names.reduce((out, name) =>
      out.split(name).join('[name]').replace(new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '[name]'), line));
    let text = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
    let shortened = false;
    if (text.length > SKILLS_LIMIT) {
      const cut = text.lastIndexOf('\n', SKILLS_LIMIT);
      text = text.slice(0, cut > SKILLS_LIMIT * 0.6 ? cut : SKILLS_LIMIT).trim();
      shortened = true;
    }
    return { text, removed, shortened };
  }

  // Keep the full notices readable below the page if dialogs are unavailable.
  if (typeof dialog.showModal === 'function') {
    policies.hidden = true;
    function showNotice() {
      const source = document.getElementById(location.hash.slice(1));
      if (!source || source.parentElement !== policies) {
        if (dialog.open) dialog.close();
        return;
      }
      const page = source.cloneNode(true);
      page.removeAttribute('id');
      page.querySelector('h2').id = 'policy-title';
      body.replaceChildren(page);
      if (!dialog.open) dialog.showModal();
      body.scrollTop = 0;
      body.focus({preventScroll: true});
    }
    function closeNotice() {
      try {
        history.replaceState(null, '', location.href.split('#')[0]);
      } catch {
        location.hash = '';
      }
      dialog.close();
    }
    dialog.querySelector('button').addEventListener('click', closeNotice);
    dialog.addEventListener('cancel', event => {
      event.preventDefault();
      closeNotice();
    });
    dialog.addEventListener('click', event => {
      if (event.target === dialog) closeNotice();
    });
    window.addEventListener('hashchange', showNotice);
    showNotice();
  }

  const LABELS = {
    workStyle: { any: 'Any work style', remote: 'Remote only', hybrid: 'Remote or hybrid', 'in-person': 'In person' },
    commute: { '10': 'Up to 10 miles', '25': 'Up to 25 miles', '50': 'Up to 50 miles', any: 'Any distance' },
    jobType: { any: 'Any job type', 'full-time': 'Full-time', 'part-time': 'Part-time', contract: 'Contract or temporary' }
  };
  const GROUPS = [['meets', 'Likely matches'], ['stretch', 'Stretch roles'], ['unchecked', 'Couldn’t check automatically']];

  // Simple checks for details people shouldn't share: emails, US phone numbers, SSNs.
  const PII = [
    /[^\s@]+@[^\s@]+\.[a-z]{2,}/i,
    /(\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/,
    /\b\d{3}-\d{2}-\d{4}\b/
  ];
  const hasPII = (text) => PII.some((re) => re.test(text));

  let lastSearch = null;
  let lastResult = null;
  let statusTimer = null;

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function safeUrl(value) {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : '';
    } catch (e) {
      return '';
    }
  }

  function localToday() {
    const d = new Date();
    return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  }

  // Turns 2026-12-13 into Dec 13, 2026 and leaves other text alone.
  function niceDate(value) {
    return String(value || '').replace(/\b(\d{4})-(\d{2})-(\d{2})\b/, (m) =>
      new Date(m + 'T00:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }));
  }

  // Ends a phrase with a period so the next label reads cleanly.
  function sentence(text) {
    const t = String(text || '').trim();
    return !t || /[.!?]$/.test(t) ? t : t + '.';
  }

  function checkedSummary(result) {
    const jobs = Array.isArray(result.jobs) ? result.jobs : [];
    const full = jobs.filter((j) => !j.check).length;
    return full === jobs.length
      ? `${jobs.length} of ${result.requested} jobs passed every check.`
      : `${jobs.length} jobs found. ${full} passed every check, and the rest are marked below.`;
  }

  function verifiedLine(result) {
    return result.instant
      ? `From the employer’s job system. List updated ${niceDate(result.verifiedOn)}.`
      : `Checked ${niceDate(result.verifiedOn)}. Confirm availability with the employer.`;
  }

  function head() {
    const h = el('div', 'results-head');
    h.append(el('h3', null, 'Search results'));
    return h;
  }

  function setLoading(isLoading, mode) {
    button.disabled = isLoading;
    button.querySelector('span').textContent = isLoading ? 'Searching…' : 'Find jobs';
    clearInterval(statusTimer);
    if (!isLoading) return;
    // Moving magnifier, step list and timer, so a long search never looks stuck.
    const view = document.getElementById('searching-template').content.firstElementChild.cloneNode(true);
    results.replaceChildren(view);
    if (window.matchMedia('(max-width: 850px)').matches || panel.getBoundingClientRect().top < 0) {
      panel.focus({ preventScroll: true });
      panel.scrollIntoView({ block: 'start' });
    }
    let steps = [...view.querySelectorAll('.search-steps li')];
    const stepText = view.querySelector('.search-step');
    const clock = view.querySelector('.search-time');
    let STARTS = [0, 50, 110, 160]; // seconds when each step usually begins
    if (mode === 'match') {
      ['Opening each job page', 'Checking employer job lists', 'Writing match notes'].forEach((t, i) => { steps[i].textContent = t; });
      steps[3].remove();
      steps = steps.slice(0, 3);
      STARTS = [0, 6, 15];
      view.querySelector('.search-note').firstChild.textContent = 'Usually under a minute. Keep this page open.';
    }
    const started = Date.now();
    let current = -1;
    const tick = () => {
      const s = Math.floor((Date.now() - started) / 1000);
      clock.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
      const stage = STARTS.filter((t) => s >= t).length - 1;
      if (stage === current) return; // only announce real changes to screen readers
      current = stage;
      steps.forEach((li, i) => {
        li.classList.toggle('done', i < stage);
        li.classList.toggle('current', i === stage);
      });
      stepText.textContent = `${steps[stage].textContent}…`;
    };
    tick();
    statusTimer = setInterval(tick, 1000);
  }

  function showMessage(message) {
    results.replaceChildren(head(), el('p', 'status', message));
  }

  function jobItem(job, result) {
    const item = el('article', 'listing');
    item.append(el('h4', null, `${job.title}, ${job.employer || 'Employer not listed'}`));

    const details = el('p', 'details');
    details.append(document.createTextNode(
      [job.location, `Pay: ${job.pay || 'Not listed'}`, `Posted: ${niceDate(job.posted)}`].filter(Boolean).join('. ') + '. '));
    if (job.group !== 'unchecked') {
      details.append(el('strong', null, 'Key requirements: '), document.createTextNode(sentence(job.requirements || 'Not listed')));
    }
    if (job.group === 'stretch' && job.missing) {
      details.append(document.createTextNode(' '), el('strong', null, 'Missing: '), document.createTextNode(sentence(job.missing)));
    }
    item.append(details);

    const verify = el('p', 'verify');
    const url = safeUrl(job.url);
    if (url) {
      const link = el('a', null, 'View employer posting (new tab)');
      link.href = url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      verify.append(link);
    }
    verify.append(document.createTextNode(job.check || verifiedLine(result)));
    item.append(verify);
    return item;
  }

  function renderResults(result) {
    const jobs = Array.isArray(result.jobs) ? result.jobs : [];
    const h = head();
    if (jobs.length) {
      const pdfButton = el('button', 'secondary', 'Download PDF');
      pdfButton.type = 'button';
      pdfButton.addEventListener('click', makePdf);
      h.append(pdfButton);
    }
    const nodes = [h, el('p', 'status', checkedSummary(result))];
    if (jobs.length) {
      const note = el('p', 'notice', 'AI summaries and match estimates may be wrong. Check each listing before applying. Employer sites have their own privacy policies.');
      nodes.push(note, el('p','fine','Your PDF includes the role, city, preferences and results. Save it on a trusted device.'));
    }
    if (result.fewerReason) nodes.push(el('p', 'status', result.fewerReason));

    GROUPS.forEach(([key, label]) => {
      const inGroup = jobs.filter((j) => j.group === key);
      if (!inGroup.length) return;
      nodes.push(el('h3', 'group', label));
      inGroup.forEach((job) => nodes.push(jobItem(job, result)));
    });

    const tips = Array.isArray(result.resumeTips) ? result.resumeTips : [];
    if (tips.length) {
      nodes.push(el('h3', 'group', 'Résumé ideas to consider'));
      const ul = el('ul', 'tips');
      tips.forEach((t) => ul.append(el('li', null, t)));
      nodes.push(ul);
    }
    results.replaceChildren(...nodes);
  }

  // jsPDF's built-in fonts only cover basic characters, so simplify text for the PDF.
  function plain(text) {
    return String(text == null ? '' : text)
      .replace(/[‘’]/g, "'").replace(/[“”]/g, '"')
      .replace(/[–—]/g, '-').replace(/…/g, '...')
      .replace(/[^\x20-\x7E]/g, '');
  }

  function makePdf() {
    if (!window.jspdf) {
      const message = el('p','error','The PDF tool could not load. Print this page to save a copy.');
      message.setAttribute('role','alert');
      results.prepend(message);
      return;
    }
    const { jsPDF } = window.jspdf;
    const doc = new jsPDF({ unit: 'pt', format: 'letter' });
    const pageW = doc.internal.pageSize.getWidth();
    const pageH = doc.internal.pageSize.getHeight();
    const margin = 54;
    const width = pageW - margin * 2;
    let y = margin;

    function write(text, size, style, after, color) {
      doc.setFont('helvetica', style || 'normal');
      doc.setFontSize(size);
      doc.setTextColor.apply(doc, color || [0, 0, 0]);
      doc.splitTextToSize(plain(text), width).forEach((line) => {
        if (y > pageH - margin) { doc.addPage(); y = margin; }
        doc.text(line, margin, y);
        y += size + 4;
      });
      doc.setTextColor(0, 0, 0);
      y += after || 0;
    }

    const r = lastResult;
    const s = lastSearch;
    write('Job leads from MatchDesk', 18, 'bold', 4);
    write('AI suggestions may be inaccurate. Confirm job details on the employer site. Never pay to apply.', 10, 'normal', 3);
    write(r.instant ? `Job list updated ${niceDate(r.verifiedOn)}` : `Checked ${niceDate(r.verifiedOn)}`, 10, 'normal', 2);
    write(`Search: ${s.jobTitles}. ${s.city}. ${LABELS.workStyle[s.workStyle]}. ${LABELS.commute[s.commute]}. ${LABELS.jobType[s.jobType]}.`, 10, 'normal', 2);
    write(r.instant ? `Top ${r.jobs.length} of ${r.total} matching jobs.` : checkedSummary(r), 10, 'normal', 2);
    if (r.fewerReason) write(r.fewerReason, 10, 'normal', 2);
    y += 8;

    let n = 0;
    (r.instant ? [['instant', 'Matching jobs']] : GROUPS).forEach(([key, label]) => {
      const inGroup = r.jobs.filter((j) => j.group === key);
      if (!inGroup.length) return;
      if (y > pageH - margin - 60) { doc.addPage(); y = margin; }
      write(label, 14, 'bold', 4);
      inGroup.forEach((job) => {
        n += 1;
        if (y > pageH - margin - 80) { doc.addPage(); y = margin; }
        write(`${n}. ${job.title}, ${job.employer || 'Employer not listed'}`, 11.5, 'bold', 1);
        write([job.location, `Pay: ${job.pay || 'Not listed'}`, `Posted: ${niceDate(job.posted)}`].filter(Boolean).join('. ') + '.', 10);
        if (!r.instant && key !== 'unchecked') write(`Key requirements: ${sentence(job.requirements || 'Not listed')}` + (key === 'stretch' && job.missing ? ` Missing: ${sentence(job.missing)}` : ''), 10);
        const url = safeUrl(job.url);
        if (url) {
          doc.setFont('helvetica', 'normal');
          doc.setFontSize(10);
          doc.setTextColor(29, 78, 216);
          doc.splitTextToSize(url, width).forEach((line) => {
            if (y > pageH - margin) { doc.addPage(); y = margin; }
            doc.textWithLink(line, margin, y, { url: url });
            y += 14;
          });
          doc.setTextColor(0, 0, 0);
        }
        write(job.check || verifiedLine(r), 9, 'normal', 4, [90, 90, 90]);
        doc.setDrawColor(200, 200, 200);
        doc.line(margin, y, pageW - margin, y);
        y += 16;
      });
    });

    const tips = Array.isArray(r.resumeTips) ? r.resumeTips : [];
    if (tips.length) {
      if (y > pageH - margin - 60) { doc.addPage(); y = margin; }
      write('Resume ideas to consider', 14, 'bold', 4);
      tips.forEach((t) => write(`- ${t}`, 10, 'normal', 2));
    }
    doc.save('matchdesk-job-leads.pdf');
  }


  // ---------- Instant search: MatchDesk's own job list, searched on this device ----------
  let jobIndex = null;
  async function loadIndex() {
    if (jobIndex) return jobIndex;
    if (location.protocol === 'file:') throw new Error('The job list needs the MatchDesk server.');
    const response = await fetch('/data/jobs.json', { cache: 'no-cache' });
    if (!response.ok) throw new Error('Today’s job list isn’t available right now.');
    const data = await response.json();
    if (!Array.isArray(data.jobs) || !data.jobs.length) throw new Error('Today’s job list isn’t ready yet.');
    jobIndex = data;
    return data;
  }

  const STATE_NAMES = {
    AL: 'alabama', AK: 'alaska', AZ: 'arizona', AR: 'arkansas', CA: 'california', CO: 'colorado', CT: 'connecticut',
    DE: 'delaware', DC: 'district of columbia', FL: 'florida', GA: 'georgia', HI: 'hawaii', ID: 'idaho', IL: 'illinois',
    IN: 'indiana', IA: 'iowa', KS: 'kansas', KY: 'kentucky', LA: 'louisiana', ME: 'maine', MD: 'maryland',
    MA: 'massachusetts', MI: 'michigan', MN: 'minnesota', MS: 'mississippi', MO: 'missouri', MT: 'montana',
    NE: 'nebraska', NV: 'nevada', NH: 'new hampshire', NJ: 'new jersey', NM: 'new mexico', NY: 'new york',
    NC: 'north carolina', ND: 'north dakota', OH: 'ohio', OK: 'oklahoma', OR: 'oregon', PA: 'pennsylvania',
    RI: 'rhode island', SC: 'south carolina', SD: 'south dakota', TN: 'tennessee', TX: 'texas', UT: 'utah',
    VT: 'vermont', VA: 'virginia', WA: 'washington', WV: 'west virginia', WI: 'wisconsin', WY: 'wyoming'
  };
  // Cities treated as within commuting range of each other (up to 25 or 50 miles).
  const METROS = [
    ['bay area', 'san jose', 'santa clara', 'sunnyvale', 'mountain view', 'palo alto', 'menlo park', 'redwood city', 'san mateo',
      'foster city', 'burlingame', 'south san francisco', 'san francisco', 'oakland', 'berkeley', 'emeryville', 'alameda',
      'fremont', 'newark', 'union city', 'hayward', 'san leandro', 'milpitas', 'cupertino', 'campbell', 'los gatos', 'saratoga',
      'los altos', 'morgan hill', 'pleasanton', 'dublin', 'livermore', 'san ramon', 'walnut creek', 'concord', 'richmond',
      'daly city', 'san bruno', 'millbrae', 'belmont', 'san carlos', 'east palo alto', 'brisbane', 'gilroy'],
    ['sacramento', 'west sacramento', 'elk grove', 'roseville', 'folsom', 'rancho cordova', 'davis', 'citrus heights'],
    ['los angeles', 'santa monica', 'culver city', 'pasadena', 'glendale', 'burbank', 'long beach', 'torrance', 'el segundo',
      'irvine', 'anaheim', 'santa ana', 'costa mesa', 'newport beach', 'el monte', 'west hollywood', 'inglewood'],
    ['san diego', 'chula vista', 'carlsbad', 'oceanside', 'escondido', 'la jolla', 'el cajon']
  ];
  const STOP = new Set(['and', 'or', 'the', 'a', 'an', 'of', 'for', 'to', 'in', 'at', 'with', 'job', 'jobs', 'position', 'role', 'work']);
  const SENIOR = /\b(senior|sr\.?|lead|principal|staff|director|head|vp|vice president|manager|chief)\b/i;

  const words = (text) => String(text || '').toLowerCase().split(/[^a-z0-9+#]+/).filter((w) => w.length > 1 && !STOP.has(w));

  // Related job titles, so "care giver" also finds "Home Health Aide" and "Patient Care Technician".
  const RELATED = [
    [/care ?giver|caretaker|home ?care|personal care|companion/i, ['caregiver', 'care giver', 'home health aide', 'home care aide', 'personal care aide', 'personal care assistant', 'caretaker', 'companion', 'certified nursing assistant', 'cna', 'nursing assistant', 'patient care technician', 'patient care tech', 'direct support professional', 'care aide', 'resident assistant', 'care partner']],
    [/\bcna\b|nursing assistant|nurse aide/i, ['certified nursing assistant', 'cna', 'nursing assistant', 'nurse aide', 'patient care technician', 'care aide']],
    [/medical assistant|patient care|dialysis/i, ['medical assistant', 'patient care technician', 'patient care tech', 'dialysis technician', 'clinical assistant']],
    [/warehouse|picker|packer|material handl|forklift|fulfillment/i, ['warehouse', 'material handler', 'picker', 'packer', 'fulfillment', 'order selector', 'forklift', 'stocker', 'shipping', 'receiving', 'inventory associate']],
    [/cashier|retail|sales associate|store associate|stocker/i, ['cashier', 'sales associate', 'store associate', 'retail associate', 'customer service associate', 'front end', 'team member', 'sales floor', 'stocker']],
    [/security|guard/i, ['security officer', 'security guard', 'patrol officer', 'access control']],
    [/driver|delivery|courier|cdl/i, ['driver', 'delivery', 'courier', 'cdl']],
    [/housekeep|room attendant|cleaner|janitor|custodian/i, ['housekeeper', 'housekeeping', 'room attendant', 'cleaner', 'janitor', 'custodian', 'environmental services', 'porter']],
    [/cook|kitchen|chef|dishwasher|food service/i, ['cook', 'line cook', 'prep cook', 'kitchen', 'chef', 'dishwasher', 'food service', 'culinary']],
    [/customer service|call center/i, ['customer service', 'call center', 'customer support', 'contact center', 'client services']],
    [/teacher|tutor|child ?care|preschool|daycare/i, ['teacher', 'tutor', 'child care', 'childcare', 'preschool', 'assistant teacher', 'teacher aide', 'paraeducator', 'instructional aide', 'after school']],
    [/assembl|production|manufactur/i, ['assembler', 'assembly', 'production associate', 'production worker', 'manufacturing', 'machine operator']]
  ];
  const escapeRe = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  function parsePlace(text) {
    const t = String(text || '').trim();
    const m = t.match(/^(.*?)[,\s]+([A-Za-z]{2})$/);
    if (m && STATE_NAMES[m[2].toUpperCase()]) return { city: m[1].trim().toLowerCase(), state: m[2].toUpperCase() };
    const code = Object.keys(STATE_NAMES).find((k) => STATE_NAMES[k] === t.toLowerCase());
    return code ? { city: '', state: code } : { city: t.toLowerCase(), state: '' };
  }

  function placeMatches(jobPlace, place, commute) {
    const l = String(jobPlace || '').toLowerCase();
    const inState = place.state && (new RegExp(`(^|[,\\s(])${place.state}\\b`).test(jobPlace) || l.includes(STATE_NAMES[place.state]));
    if (place.city && l.includes(place.city)) return true;
    if (commute === 'any') return Boolean(inState);
    if (commute === '10' || !place.city) return false;
    const metro = METROS.find((m) => m.includes(place.city));
    return Boolean(metro && metro.some((c) => l.includes(c)));
  }

  function typeMatches(type, wanted) {
    if (!type || wanted === 'any') return true;
    return wanted === 'full-time' ? /full/i.test(type) : wanted === 'part-time' ? /part/i.test(type) : /contract|temporary/i.test(type);
  }

  function searchIndex(index, data) {
    const phrases = data.jobTitles.toLowerCase().split(/,|;|\/|\bor\b/).map((p) => p.trim()).filter((p) => p.length > 2);
    const wanted = [...new Set(words(data.jobTitles))];
    const mainWords = new Set(phrases.map((p) => words(p).pop()).filter(Boolean));
    const relatedTerms = [...new Set(RELATED.filter(([re]) => re.test(data.jobTitles)).flatMap(([, terms]) => terms))]
      .map((t) => new RegExp(`\\b${escapeRe(t)}\\b`, 'i'));
    const entryLevel = /\b(junior|jr|entry|associate|trainee|intern|assistant|new grad|beginner)\b/i.test(`${data.jobTitles} ${data.extra}`);
    const place = parsePlace(data.city);
    const today = Date.parse(localToday());
    const scored = [];
    for (const j of index.jobs) {
      const title = j.t.toLowerCase();
      const hits = wanted.filter((w) => title.includes(w)).length;
      const phraseHit = phrases.some((p) => title.includes(p));
      const relatedHit = relatedTerms.some((re) => re.test(j.t));
      if (!hits && !phraseHit && !relatedHit) continue;
      const mainHit = [...mainWords].some((w) => title.includes(w));
      if (!phraseHit && !relatedHit && wanted.length > 1 && hits < Math.min(2, wanted.length) && !mainHit) continue;
      const remote = j.w === 'remote' || /\bremote\b/i.test(j.l);
      const hybrid = j.w === 'hybrid' || /\bhybrid\b/i.test(j.l);
      const near = placeMatches(j.l, place, data.commute);
      if (data.workStyle === 'remote' && !remote) continue;
      if (data.workStyle === 'hybrid' && !(remote || (hybrid && near))) continue;
      if (data.workStyle === 'in-person' && (remote || !near)) continue;
      if (data.workStyle === 'any' && !(remote || near)) continue;
      if (!typeMatches(j.y, data.jobType)) continue;
      let score = (phraseHit ? 12 : 0) + (relatedHit ? 8 : 0) + hits * 3 + (hits === wanted.length ? 4 : 0) + (near ? 2 : 0);
      if (entryLevel && SENIOR.test(j.t)) score -= 10;
      if (j.p) {
        const age = (today - Date.parse(j.p)) / 86400000;
        score += age <= 7 ? 3 : age <= 14 ? 2 : 1;
      }
      scored.push({ j, score });
    }
    scored.sort((a, b) => b.score - a.score || (b.j.p || '').localeCompare(a.j.p || ''));
    return scored.map((x) => x.j);
  }

  function placeLabel(j) {
    if (j.w === 'remote' && !/remote/i.test(j.l)) return `${j.l || 'United States'} (Remote)`;
    if (j.w === 'hybrid' && !/hybrid/i.test(j.l)) return `${j.l} (Hybrid)`;
    return j.l || 'Location not listed';
  }

  function actionsFor(data, topJobs) {
    const row = el('div', 'result-actions');
    if (topJobs.length) {
      const notes = el('button', 'secondary', `Get AI match notes for the top ${topJobs.length}`);
      notes.type = 'button';
      notes.addEventListener('click', () => runMatch(data, topJobs));
      row.append(notes);
    }
    const wider = el('button', topJobs.length ? 'secondary' : 'secondary lead', topJobs.length ? 'Search the wider web (1–3 min)' : 'Search the wider web now (1–3 min)');
    wider.type = 'button';
    wider.addEventListener('click', () => runWebSearch(data));
    row.append(wider);
    return [row, el('p', 'fine', 'The basic search runs on your device. AI match notes and wider searches send your entries to Anthropic’s Claude AI.')];
  }

  function renderInstant(found, index, data) {
    const shown = found.slice(0, 50);
    const updated = String(index.generated || '').slice(0, 10);
    lastResult = {
      instant: true, total: found.length, requested: found.length, verifiedOn: updated, fewerReason: '', resumeTips: [],
      jobs: shown.map((j) => ({
        group: 'instant', id: j.i, title: j.t, employer: j.c, location: placeLabel(j), pay: j.s || '',
        posted: j.p || 'date not shown', type: j.y || '', url: j.u, requirements: ''
      }))
    };
    const h = head();
    if (shown.length) {
      const pdfButton = el('button', 'secondary', 'Download PDF');
      pdfButton.type = 'button';
      pdfButton.addEventListener('click', makePdf);
      h.append(pdfButton);
    }
    const nodes = [h];
    const count = found.length.toLocaleString('en-US');
    nodes.push(el('p', 'status', found.length
      ? `${count} matching ${found.length === 1 ? 'job' : 'jobs'} from employer job systems${found.length > shown.length ? `. Showing the top ${shown.length}` : ''}. List updated ${niceDate(updated)}.`
      : `No matches in today’s job list (updated ${niceDate(updated)}). Search the wider web to look on employer sites beyond the list, including local employers in this field.`));
    nodes.push(...actionsFor(data, lastResult.jobs.slice(0, Math.min(Number(data.count) || 10, 15))));
    lastResult.jobs.forEach((job) => {
      const item = el('article', 'listing');
      item.append(el('h4', null, `${job.title}, ${job.employer}`));
      item.append(el('p', 'details', [job.location, `Pay: ${job.pay || 'Not listed'}`, `Posted: ${niceDate(job.posted)}`, job.type].filter(Boolean).join('. ') + '.'));
      const verify = el('p', 'verify');
      const url = safeUrl(job.url);
      if (url) {
        const link = el('a', null, 'View employer posting (new tab)');
        link.href = url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        verify.append(link);
      }
      verify.append(document.createTextNode(verifiedLine(lastResult)));
      item.append(verify);
      nodes.push(item);
    });
    results.replaceChildren(...nodes);
  }

  function renderUnavailable(data, message) {
    results.replaceChildren(head(), el('p', 'status', `${message} You can still search the wider web.`), ...actionsFor(data, []));
  }

  async function runMatch(data, topJobs) {
    await runServer('/api/match', { ...data, ids: topJobs.map((j) => j.id) }, 'match');
  }

  async function runWebSearch(data) {
    await runServer('/api/search', data, 'web');
  }

  async function runServer(path, payload, mode) {
    if (button.disabled) return;
    const data = lastSearch;
    const controller = new AbortController();
    activeSearch = controller;
    setLoading(true, mode);
    try {
      if (location.protocol === 'file:') throw new Error('Live search requires the MatchDesk server. It is unavailable in a local file.');
      const response = await fetch(path, {
        method: 'POST', signal: controller.signal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const out = await response.json().catch(() => ({}));
      if (controller.signal.aborted) return;
      if (response.status === 404 || response.status === 405 || (response.ok && !Array.isArray(out.jobs))) {
        throw new Error('This search is unavailable on this preview.');
      }
      if (!response.ok) throw new Error(out.error || 'The search didn’t finish. Try again in a minute.');
      lastSearch = data;
      lastResult = out;
      setLoading(false);
      renderResults(out);
    } catch (err) {
      if (controller.signal.aborted) return;
      setLoading(false);
      showMessage(err.message || 'The search didn’t finish. Try again in a minute.');
    }
  }

  form.addEventListener('reset', () => {
    activeSearch?.abort();
    activeSearch = null;
    lastSearch = lastResult = null;
    setLoading(false);
    errorEl.textContent = '';
    resumeStatus.textContent = '';
    results.innerHTML = original;
    queueMicrotask(countSkills);
    form.elements.jobTitles.focus();
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    errorEl.textContent = '';

    const data = {
      jobTitles: form.elements.jobTitles.value.trim(),
      skills: form.elements.skills.value.trim(),
      city: form.elements.city.value.trim(),
      workStyle: form.elements.workStyle.value,
      commute: form.elements.commute.value,
      jobType: form.elements.jobType.value,
      count: form.elements.count.value,
      extra: form.elements.extra.value.trim(),
      today: localToday()
    };

    if (!data.jobTitles || !data.skills || !data.city) {
      (form.elements.jobTitles.value.trim() ? form.elements.skills.value.trim() ? form.elements.city : form.elements.skills : form.elements.jobTitles).focus();
      errorEl.textContent = 'Add the kind of job you want, your skills and a city to search.';
      return;
    }
    if ([data.jobTitles, data.skills, data.city, data.extra].some(hasPII)) {
      [form.elements.jobTitles,form.elements.skills,form.elements.city,form.elements.extra].find(field => hasPII(field.value))?.focus();
      errorEl.textContent = 'Remove phone numbers, email addresses or ID numbers, then search again.';
      return;
    }

    if (button.disabled) return;
    activeSearch?.abort();
    activeSearch = null;
    lastSearch = lastResult = null;
    button.disabled = true;
    showMessage('Loading today’s job list…');
    try {
      const index = await loadIndex();
      lastSearch = data;
      renderInstant(searchIndex(index, data), index, data);
    } catch (err) {
      lastSearch = data;
      renderUnavailable(data, err.message);
    } finally {
      button.disabled = false;
    }
  });
})();
