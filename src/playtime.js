// Spielminuten-Zähler: die eigene Spielzeit bleibt am Gerät, dazu zählt jede gespielte
// Minute anonym (ohne Namen, ohne Kennung) in einen gemeinsamen Zähler aller Rindsviecher.
// Zähldienst: Abacus (abacus.jasoncameron.dev) – nur „+1“ und „Stand abfragen“.
const API = 'https://abacus.jasoncameron.dev';
const NS = 'rindsviecher-fsgame';
const KEY = 'spielminuten';
const LS = 'rindsviecher_playtime';

export class Playtime {
  constructor(app) {
    this.app = app;
    this.data = { sec: 0, acc: 0, pending: 0, global: null, globalAt: 0 };
    try { Object.assign(this.data, JSON.parse(localStorage.getItem(LS) || '{}')); } catch (e) { /* egal */ }
    this.saveT = 0;
    this.sending = false;
    this.fetching = false;
    this.listeners = new Set();
    this.disabled = new URLSearchParams(location.search).has('autotest'); // Tests zählen ned mit
    window.addEventListener('online', () => this.flush());
  }

  get shared() { return this.app.settings.shareStats !== false && !this.disabled; }
  get myMinutes() { return Math.floor(this.data.sec / 60); }
  get globalMinutes() { return this.data.global; }

  save() {
    try { localStorage.setItem(LS, JSON.stringify(this.data)); } catch (e) { /* egal */ }
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit() { this.listeners.forEach((fn) => { try { fn(this); } catch (e) { /* egal */ } }); }

  // pro Frame: zählt nur echte, laufende Gefechte (ka Menü-Demo, ka Pause, Tab sichtbar)
  tick(realDt, game) {
    if (!game || game.demo || game.paused || document.hidden || game.phase === 'gameover') return;
    const dt = Math.min(realDt, 1);
    this.data.sec += dt;
    this.data.acc += dt;
    if (this.data.acc >= 60) {
      this.data.acc -= 60;
      if (this.shared) this.data.pending = Math.min(this.data.pending + 1, 600);
      this.save();
      this.flush();
      this.emit();
    }
    this.saveT += dt;
    if (this.saveT > 15) { this.saveT = 0; this.save(); }
  }

  // offene Minuten an den Gesamtzähler schicken (nacheinander, schont das Rate-Limit)
  async flush() {
    if (!this.shared || this.sending || this.data.pending <= 0 || navigator.onLine === false) return;
    this.sending = true;
    try {
      let n = Math.min(this.data.pending, 8);
      while (n-- > 0) {
        const r = await fetch(`${API}/hit/${NS}/${KEY}`, { cache: 'no-store' });
        if (!r.ok) break;
        const j = await r.json();
        this.data.pending--;
        if (typeof j.value === 'number') { this.data.global = j.value; this.data.globalAt = Date.now(); }
        this.save();
        this.emit();
        if (n > 0) await new Promise((res) => setTimeout(res, 400));
      }
    } catch (e) { /* offline oder Dienst weg – später nochmal */ }
    this.sending = false;
  }

  // Stand vom Gesamtzähler holen
  async refresh() {
    if (!this.shared || this.fetching || navigator.onLine === false) return;
    this.fetching = true;
    try {
      const r = await fetch(`${API}/get/${NS}/${KEY}`, { cache: 'no-store' });
      if (r.ok) {
        const j = await r.json();
        if (typeof j.value === 'number') { this.data.global = j.value; this.data.globalAt = Date.now(); this.save(); }
      } else if (r.status === 404) {
        this.data.global = this.data.global || 0;
      }
    } catch (e) { /* egal */ }
    this.fetching = false;
    this.emit();
    this.flush();
  }
}

// 12345 → „12.345“
export function fmtNum(n) {
  return String(Math.max(0, Math.round(n))).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}
