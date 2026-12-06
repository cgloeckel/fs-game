// Als App installieren (PWA): Service Worker anmelden und den Installieren-Knopf steuern.
// Android/Chrome/Edge: echter Installations-Dialog. iPhone/iPad: Anleitung übers Teilen-Menü.
import { esc } from './util.js';

export class Installer {
  constructor() {
    this.deferred = null;
    this.box = null;
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      this.deferred = e;
      this.refresh();
    });
    window.addEventListener('appinstalled', () => {
      this.deferred = null;
      this.justInstalled = true;
      this.refresh();
    });
    const p = new URLSearchParams(location.search);
    if ('serviceWorker' in navigator && window.isSecureContext && (!p.has('autotest') || p.has('swtest'))) {
      window.addEventListener('load', () => navigator.serviceWorker.register('./sw.js').catch(() => { /* egal */ }));
    }
  }

  get standalone() {
    return matchMedia('(display-mode: standalone)').matches || matchMedia('(display-mode: fullscreen)').matches || navigator.standalone === true;
  }

  get ios() {
    return /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }

  html() {
    if (this.standalone) return '<div class="inst-ok">📲 Rindsviecher läuft schon als App – passt!</div>';
    if (this.justInstalled) return '<div class="inst-ok">📲 Installiert! Du findest Rindsviecher jetzt am Startbildschirm.</div>';
    return `<button class="btn" data-a="install">📲 Als App installieren</button>
      <p class="small">Eigenes Symbol am Startbildschirm, Vollbild ohne Browserleisten – und spielbar auch ohne Internet.</p>
      <div class="inst-help hidden"></div>`;
  }

  bind(box, toast) {
    this.box = box;
    this.toast = toast;
    const b = box.querySelector('[data-a="install"]');
    if (!b) return;
    b.onclick = async () => {
      if (this.deferred) {
        const ev = this.deferred;
        this.deferred = null;
        ev.prompt();
        try {
          const choice = await ev.userChoice;
          if (choice && choice.outcome === 'accepted') { this.justInstalled = true; toast('Servas! Rindsviecher kommt auf den Startbildschirm.'); }
          else toast('Na guat, dann ned. Geht später a no.');
        } catch (e) { /* egal */ }
        this.refresh();
        return;
      }
      const help = box.querySelector('.inst-help');
      help.innerHTML = this.ios
        ? `<b>So geht's am iPhone/iPad:</b><ol><li>Unten (am iPad oben) auf <b>Teilen</b> <span class="ico">⬆︎</span> tippen</li><li><b>„Zum Home-Bildschirm“</b> wählen</li><li>Oben rechts auf <b>Hinzufügen</b></li></ol>`
        : `<b>So geht's:</b><ol><li>Im Browser-Menü <b>⋮</b> (oder in der Adressleiste) auf <b>„App installieren“</b> bzw. <b>„Zum Startbildschirm hinzufügen“</b> tippen</li><li>Bestätigen – fertig</li></ol><p class="small">${esc('Klappt am besten mit Chrome, Edge oder Samsung Internet. Firefox am PC kann leider keine Apps installieren.')}</p>`;
      help.classList.remove('hidden');
      help.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    };
  }

  refresh() {
    if (!this.box || !this.box.isConnected) return;
    this.box.innerHTML = this.html();
    this.bind(this.box, this.toast);
  }
}
