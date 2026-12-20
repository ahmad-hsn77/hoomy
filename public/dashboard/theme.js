(() => {
  const preferenceKey = 'hoomyDashboardTheme';
  const systemTheme = window.matchMedia('(prefers-color-scheme: dark)');
  const toggle = document.getElementById('themeToggle');
  let preference = localStorage.getItem(preferenceKey);

  function applyTheme() {
    const dark = preference ? preference === 'dark' : systemTheme.matches;
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    toggle.setAttribute('aria-pressed', String(dark));
    toggle.textContent = dark ? '☀' : '☾';
  }

  toggle.addEventListener('click', () => {
    preference = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    localStorage.setItem(preferenceKey, preference);
    applyTheme();
  });
  systemTheme.addEventListener('change', applyTheme);
  applyTheme();
})();
