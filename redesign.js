/* Presentation only. Existing controls and their event handlers are retained. */
(() => {
  const nav = document.getElementById('sidebar-nav');
  if (!nav) return;
  const groups = [];
  for (const [title, views] of [
    ['Attendance', ['violations-view', 'students-view', 'scan-attendance-view', 'kiosk']],
    ['System', ['system-status-view', 'ai-assistant-view', 'settings-view', 'help-view']]
  ]) {
    const details = document.createElement('details');
    details.className = 'rp-menu';
    const summary = document.createElement('summary');
    summary.textContent = title;
    const panel = document.createElement('div');
    panel.className = 'rp-menu-panel';
    for (const view of views) {
      const button = view === 'kiosk' ? document.getElementById('sidebar-open-kiosk') : nav.querySelector(`[data-view="${view}"]`);
      if (button) panel.append(button);
    }
    details.append(summary, panel);
    nav.append(details);
    groups.push(details);
  }
  const foot = document.querySelector('.sidebar-foot');
  const account = document.createElement('details');
  account.className = 'rp-menu rp-account';
  const summary = document.createElement('summary');
  summary.textContent = 'Account';
  const panel = document.createElement('div');
  panel.className = 'rp-menu-panel';
  panel.append(...foot.children);
  account.append(summary, panel);
  foot.append(account);
  groups.push(account);
  groups.forEach(menu => menu.addEventListener('toggle', () => {
    if (menu.open) groups.forEach(other => { if (other !== menu) other.open = false; });
  }));
  document.addEventListener('click', e => groups.forEach(menu => {
    if (!menu.contains(e.target) || e.target.closest('button')) menu.open = false;
  }));
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') groups.forEach(menu => {
      if (menu.open) { menu.open = false; menu.querySelector('summary').focus(); }
    });
  });
  const sync = () => {
    nav.querySelectorAll('[data-view]').forEach(button => {
      if (button.classList.contains('active')) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    });
    groups.forEach(menu => menu.classList.toggle('has-active', !!menu.querySelector('.active')));
  };
  new MutationObserver(sync).observe(nav, {subtree:true, attributes:true, attributeFilter:['class']});
  sync();
})();
