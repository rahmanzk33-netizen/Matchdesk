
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
    counter.textContent = form.elements.skills.value.length.toLocaleString('en-US') + ' / 1,500';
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
  const GROUPS = [['meets', 'Likely matches'], ['stretch', 'Stretch roles']];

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

  function verifiedLine(result) {
    return `Checked ${niceDate(result.verifiedOn)}. Confirm availability with the employer.`;
  }

  function head() {
    const h = el('div', 'results-head');
    h.append(el('h3', null, 'Search results'));
    return h;
  }

  function setLoading(isLoading) {
    button.disabled = isLoading;
    button.querySelector('span').textContent = isLoading ? 'Searching…' : 'Find jobs';
    clearInterval(statusTimer);
    if (!isLoading) return;
    const status = el('p', 'status', 'Searching employer job sites…');
    results.replaceChildren(status);
    if (window.matchMedia('(max-width: 850px)').matches || panel.getBoundingClientRect().top < 0) {
      panel.focus({ preventScroll: true });
      panel.scrollIntoView({ block: 'start' });
    }
    const started = Date.now();
    statusTimer = setInterval(() => {
      const s = (Date.now() - started) / 1000;
      status.textContent = s < 50 ? 'Searching employer job sites…'
        : s < 110 ? 'Opening each job page to make sure it’s still open…'
        : s < 160 ? 'Checking each job against the employer’s job list…'
        : 'Writing up the jobs that passed…';
    }, 2000);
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
    details.append(el('strong', null, 'Key requirements: '), document.createTextNode(sentence(job.requirements || 'Not listed')));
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
    verify.append(document.createTextNode(verifiedLine(result)));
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
    const nodes = [h, el('p', 'status', `${jobs.length} of ${result.requested} jobs passed every check.`)];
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
    write(`Checked ${niceDate(r.verifiedOn)}`, 10, 'normal', 2);
    write(`Search: ${s.jobTitles}. ${s.city}. ${LABELS.workStyle[s.workStyle]}. ${LABELS.commute[s.commute]}. ${LABELS.jobType[s.jobType]}.`, 10, 'normal', 2);
    write(`${r.jobs.length} of ${r.requested} jobs passed every check.`, 10, 'normal', 2);
    if (r.fewerReason) write(r.fewerReason, 10, 'normal', 2);
    y += 8;

    let n = 0;
    GROUPS.forEach(([key, label]) => {
      const inGroup = r.jobs.filter((j) => j.group === key);
      if (!inGroup.length) return;
      if (y > pageH - margin - 60) { doc.addPage(); y = margin; }
      write(label, 14, 'bold', 4);
      inGroup.forEach((job) => {
        n += 1;
        if (y > pageH - margin - 80) { doc.addPage(); y = margin; }
        write(`${n}. ${job.title}, ${job.employer || 'Employer not listed'}`, 11.5, 'bold', 1);
        write([job.location, `Pay: ${job.pay || 'Not listed'}`, `Posted: ${niceDate(job.posted)}`].filter(Boolean).join('. ') + '.', 10);
        write(`Key requirements: ${sentence(job.requirements || 'Not listed')}` + (key === 'stretch' && job.missing ? ` Missing: ${sentence(job.missing)}` : ''), 10);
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
        write(verifiedLine(r), 9, 'normal', 4, [90, 90, 90]);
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

  form.addEventListener('reset', () => {
    activeSearch?.abort();
    activeSearch = null;
    lastSearch = lastResult = null;
    setLoading(false);
    errorEl.textContent = '';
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
    const controller = new AbortController();
    activeSearch = controller;
    lastSearch = lastResult = null;
    setLoading(true);
    try {
      if (location.protocol === 'file:') throw new Error('Live search requires the MatchDesk server. It is unavailable in a local file.');
      const response = await fetch('/api/search', {
        method: 'POST', signal: controller.signal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(data)
      });
      const out = await response.json().catch(() => ({}));
      if (controller.signal.aborted) return;
      if (response.status === 404 || response.status === 405 || (response.ok && !Array.isArray(out.jobs))) {
        throw new Error('Job search is unavailable on this preview. No matches were retrieved.');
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
  });
})();
