// 首屏同步主题设置，避免深浅色闪烁（普通脚本，位于 <head>）
(function () {
  try {
    var saved = localStorage.getItem('taiyi-theme');
    var theme = saved === 'light' || saved === 'dark'
      ? saved
      : (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    document.documentElement.setAttribute('data-theme', theme);
  } catch (e) {
    document.documentElement.setAttribute('data-theme', 'light');
  }
})();
