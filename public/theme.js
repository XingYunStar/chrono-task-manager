(() => {
  try {
    const stored = window.localStorage.getItem('chrono:theme');
    const prefersLight =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-color-scheme: light)').matches;
    const theme =
      stored === 'light' || stored === 'dark'
        ? stored
        : prefersLight
          ? 'light'
          : 'dark';
    document.documentElement.setAttribute('data-theme', theme);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', theme === 'light' ? '#edf3f6' : '#070b10');
  } catch {
    // Keep the HTML default (dark) when storage is unavailable.
  }
})();
