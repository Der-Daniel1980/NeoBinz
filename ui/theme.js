// Helles/dunkles Design. Läuft als klassisches Skript im <head>, damit das Fenster nicht erst hell aufblitzt.
// Die Wahl ('auto' | 'light' | 'dark') steht in der Konfiguration (ui.theme); localStorage merkt sie sich nur für den Start.
(() => {
  // meta theme-color für installierte Web-Apps und Mobilgeräte, gleich --surface in style.css. Das App-Fenster von
  // NeoBinz beachtet sie nicht: Seine Titelleiste stellt set_profile_theme in platform.rs beim Öffnen ein.
  const TITLEBAR = { light: '#ffffff', dark: '#1b2029' };
  const KEY = 'nbTheme';
  const system = matchMedia('(prefers-color-scheme: dark)');
  const valid = (v) => (v === 'light' || v === 'dark' ? v : 'auto');
  let choice = 'auto';
  try { choice = valid(localStorage.getItem(KEY)); } catch { /* gesperrt: Systemdesign */ }
  const current = () => (choice === 'auto' ? (system.matches ? 'dark' : 'light') : choice);
  function apply() {
    const theme = current();
    document.documentElement.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]').content = TITLEBAR[theme];
    document.dispatchEvent(new Event('nb-theme'));
  }
  system.addEventListener('change', apply);
  window.nbTheme = {
    current,
    set(v) {
      choice = valid(v);
      try { localStorage.setItem(KEY, choice); } catch { /* gesperrt */ }
      apply();
    },
  };
  apply();
})();
