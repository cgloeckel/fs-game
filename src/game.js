// Ein Gefecht: Rundenablauf, Waffenwirkung, Gegenstände, Sieg und Niederlage.
import * as THREE from 'three';
import { World } from './world.js';
import { FX } from './fx.js';
import { CameraRig } from './camera.js';
import { Unit } from './unit.js';
import { Projectile, simulate } from './projectile.js';
import { AI } from './ai.js';
import { RNG } from './rng.js';
import { THEMES, WEAPONS, STAMINA_PER_M, WALK_SPEED, CRATE_WEAPONS, factionById, GRAVITY, FACTIONS, MAP_SIZES, WORLD_SIZE, resolveTeamColors } from './config.js';
import { Forts } from './fort.js';
import { itemGeometry, materials } from './models.js';
import { line, pick, ANNOUNCE } from './text.js';
import { clamp, dist2D, DEG } from './util.js';
import { audio } from './audio.js';
import { Life } from './life.js';

const V3 = THREE.Vector3;
const NOOP_HUD = new Proxy({}, { get: () => () => {} });
const DSTEP = 1 / 30;
// Kuhglocken-Ton je Fraktion
const TEAM_BELL = [1, 1.12, 0.89, 1.26, 0.84, 1.19, 0.94, 1.06, 0.79, 1.33];
const SWARM_A = new THREE.Color('#1a1a1a');
const SWARM_B = new THREE.Color('#f2c400');
const SMOKE_D = new THREE.Color('#3a3a3a');
const SMOKE_L = new THREE.Color('#9a9a9a');

function gauss() {
  return (Math.random() + Math.random() + Math.random() - 1.5) / 1.5;
}

export class Game {
  constructor(app, opts) {
    this.app = app;
    this.opts = opts;
    this.demo = opts.mode === 'demo';
    this.hud = this.demo ? NOOP_HUD : app.hud;
    this.settings = app.settings;
    this.rules = Object.assign({
      wind: 0.4, turnTime: app.settings.turnTime || 60, risingWater: 0, mines: 0, fog: false, crates: true, maxRounds: 40,
    }, opts.rules || {});
    this.rng = new RNG((opts.seed || 1) * 977 + 13);
    this.scene = new THREE.Scene();
    this.theme = THEMES[opts.theme] || THEMES.alm;
    this.time = 0;
    this.timers = [];
    this.frameWaiters = [];
    this.projectiles = [];
    this.mines = [];
    this.tnts = [];
    this.crates = [];
    this.gases = [];
    this.planes = [];
    this.swarms = [];
    this.tractors = [];
    this.stuck = [];
    this.units = [];
    this.teams = [];
    this.played = new Set();
    this.phase = 'intro';
    this.round = 1;
    this.turnIdx = -1;
    this.wind = { x: 0, z: 0 };
    this.power = 0;
    this.charging = false;
    this.overview = false;
    this.paused = false;
    this.disposed = false;
    this.busy = 0;
    this.settleT = 0;
    this.settleT2 = 0;
    this.shot = null;
    this.lastEvent = null;
    this.lastPower = {};
    this.powerHint = null;
    this.aimInfo = null;
    this.targetPoint = null;
    this.saidBlock = 0;
    this.log = [];
    this.turnCount = 0;

    const ms = MAP_SIZES[this.rules.mapSize] || MAP_SIZES.mittel;
    this.mapScale = ms.size / WORLD_SIZE;
    this.world = new World(this.scene, this.theme, opts.seed || 1, app.quality, {
      fog: this.rules.fog, maibaum: this.rules.maibaum, planSpawns: (t) => this.planSpawns(t), size: ms.size,
    });
    this.forts = new Forts(this);
    this.terrain = this.world.terrain;
    this.fx = new FX(this.scene, app.quality);
    this.fx.terrain = this.terrain;
    this.cam = new CameraRig(app.aspect());
    this.cam.terrain = this.terrain;
    this.cam.worldScale = this.mapScale;
    this.env = { terrain: this.terrain, wind: this.wind, units: this.units, obstacles: this.world.obstacles, grid: this.world.obstacleGrid, waterLevel: 0, owner: null };
    this.envCalm = { ...this.env, wind: { x: 0, z: 0 } };
    this.createTeams();
    this.life = new Life(this, opts.seed || 1);
    this.createMarkers();
    if (this.rules.mines) this.scatterMines(Math.round(this.rules.mines * this.mapScale * this.mapScale));
  }

  // --- Aufbau -------------------------------------------------------------
  // Startplätze: alle Viecher werden über die ganze Insel verstreut (reihum je Team),
  // mit Mindestabstand zu Gegnern und möglichst weit weg vom Ufer.
  planSpawns(T) {
    const rng = this.rng;
    const teams = this.opts.teams;
    const n = teams.length;
    this.spawnSpots = teams.map(() => []);
    const placed = [];
    const avoid = [];
    const anyLand = () => {
      for (let i = 0; i < 400; i++) {
        const x = rng.range(-40, 40) * this.mapScale, z = rng.range(-40, 40) * this.mapScale;
        if (T.heightAt(x, z) > T.waterLevel + 0.8) return { x, z };
      }
      return { x: 0, z: 0 };
    };
    const nearWater = (x, z) => {
      for (const r of [2.5, 5]) {
        for (let a = 0; a < 8; a++) {
          const ang = (a / 8) * Math.PI * 2;
          if (T.heightAt(x + Math.sin(ang) * r, z + Math.cos(ang) * r) < T.waterLevel + 0.2) return true;
        }
      }
      return false;
    };
    const maxU = Math.max(...teams.map((t) => t.soldiers.length));
    const start = rng.int(0, n - 1);
    const order = [];
    for (let i = 0; i < maxU; i++) {
      for (let j = 0; j < n; j++) {
        const k = (start + j) % n;
        if (i < teams[k].soldiers.length) order.push(k);
      }
    }
    for (const k of order) {
      let best = null, bestScore = -Infinity;
      for (let c = 0; c < 90; c++) {
        const x = rng.range(-T.half * 0.8, T.half * 0.8), z = rng.range(-T.half * 0.8, T.half * 0.8);
        if (T.heightAt(x, z) < T.waterLevel + 0.9) continue;
        if (T.slopeAt(x, z) > 0.5) continue;
        let minAll = 60, minEnemy = 60, minFriend = 60;
        for (const p of placed) {
          const d = dist2D(p.x, p.z, x, z);
          if (d < minAll) minAll = d;
          if (p.team === k) { if (d < minFriend) minFriend = d; } else if (d < minEnemy) minEnemy = d;
        }
        let score = Math.min(minAll, 22 * this.mapScale) + rng.range(0, 6);
        if (minEnemy < 10) score -= 60;
        if (minFriend < 6) score -= 25;
        if (nearWater(x, z)) score -= 12;
        if (score > bestScore) { bestScore = score; best = { x, z }; }
      }
      if (!best) best = anyLand();
      placed.push({ x: best.x, z: best.z, team: k });
      this.spawnSpots[k].push(best);
      avoid.push({ x: best.x, z: best.z, r: 2.6 });
    }
    return avoid;
  }

  createTeams() {
    const colors = resolveTeamColors(this.opts.teams);
    this.opts.teams.forEach((td, k) => {
      const f = factionById(td.faction);
      const team = {
        idx: k, faction: f, name: f.name, short: f.short, color: colors[k], control: td.control,
        difficulty: td.difficulty || 'normal', units: [], next: 0, alive: true, human: td.control === 'human', label: td.label,
      };
      td.soldiers.forEach((s, i) => {
        const u = new Unit(this, s, team);
        const sp = this.spawnSpots[k][i];
        u.pos.set(sp.x, this.terrain.heightAt(sp.x, sp.z), sp.z);
        u.yaw = Math.atan2(-sp.x, -sp.z) + this.rng.range(-0.4, 0.4);
        u.animate(0);
        team.units.push(u);
        this.units.push(u);
      });
      if (!team.human) team.ai = new AI(this, team, team.difficulty);
      this.teams.push(team);
    });
  }

  createMarkers() {
    this.arrow = new THREE.Mesh(itemGeometry('arrow'), new THREE.MeshBasicMaterial({ color: 0xffffff }));
    this.arrow.scale.setScalar(0.7);
    this.arrow.visible = false;
    this.marker = new THREE.Mesh(itemGeometry('marker'), new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.9 }));
    this.marker.visible = false;
    const rg = new THREE.TorusGeometry(1, 0.05, 4, 72);
    rg.rotateX(Math.PI / 2);
    this.rangeRing = new THREE.Mesh(rg, new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.45 }));
    this.rangeRing.visible = false;
    this.previewArr = new Float32Array(150 * 3);
    this.previewGeo = new THREE.BufferGeometry();
    this.previewGeo.setAttribute('position', new THREE.BufferAttribute(this.previewArr, 3).setUsage(THREE.DynamicDrawUsage));
    this.previewGeo.setDrawRange(0, 0);
    this.preview = new THREE.Points(this.previewGeo, new THREE.PointsMaterial({ size: 0.3, color: 0xffffff, transparent: true, opacity: 0.9, depthWrite: false, depthTest: false }));
    this.preview.frustumCulled = false;
    this.laserGeo = new THREE.BufferGeometry().setFromPoints([new V3(), new V3(0, 1, 0)]);
    this.laser = new THREE.Line(this.laserGeo, new THREE.LineBasicMaterial({ color: 0xff3b30, transparent: true, opacity: 0.7 }));
    this.laser.frustumCulled = false;
    this.laser.visible = false;
    this.impactRing = new THREE.Mesh(itemGeometry('marker'), new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.9, depthTest: false }));
    this.impactRing.renderOrder = 6;
    this.impactRing.visible = false;
    this.scene.add(this.arrow, this.marker, this.rangeRing, this.preview, this.laser, this.impactRing);
  }

  scatterMines(n) {
    for (let i = 0; i < n; i++) {
      const s = this.world.findSpot(this.rng, { maxSlope: 0.6, minDist: 0.5, minH: 0.8, area: 0.8 });
      if (!s) continue;
      if (this.units.some((u) => dist2D(u.pos.x, u.pos.z, s.x, s.z) < 4.5)) continue;
      this.addMine(new V3(s.x, s.y, s.z), null, true);
    }
  }

  addMine(p, owner, armed) {
    const mesh = new THREE.Mesh(itemGeometry('mine'), materials().item);
    mesh.position.copy(p);
    mesh.rotation.y = Math.random() * 6;
    mesh.castShadow = true;
    this.scene.add(mesh);
    this.mines.push({ pos: p, mesh, armed, trig: -1, owner, W: WEAPONS.mine, dead: false });
  }

  // --- Ablauf -------------------------------------------------------------
  start() {
    this.cam.setMode('orbit', { pos: new V3(0, 4, 0) }, { dist: 78 * this.mapScale, pitch: 0.55 });
    this.cam.yaw = this.rng.range(0, 6.28);
    this.cam.dist = 120;
    this.turnIdx = (this.opts.firstTeam ?? this.rng.int(0, this.teams.length - 1)) - 1;
    if (this.demo) {
      this.after(1.5, () => this.startTurn());
      return;
    }
    this.hud.setupMatch(this);
    this.hud.announce(this.opts.title || 'Gefecht!', `${this.theme.name}${this.rules.fog ? ' · Nebel' : ''}${this.rules.risingWater ? ' · Hochwasser' : ''}`, 2.4);
    this.sfx('bell', 0.35, 0, 1);
    this.after(2.6, () => this.startTurn());
  }

  addLog(msg) {
    this.log.push(`${this.time.toFixed(1)}s ${msg}`);
    if (this.log.length > 300) this.log.shift();
  }

  after(sec, fn) { this.timers.push({ t: sec, fn }); }
  wait(sec) { return new Promise((res) => this.after(sec, res)); }
  nextFrame() { return new Promise((res) => this.frameWaiters.push(res)); }

  sfx(name, ...args) {
    if (this.demo || !audio[name]) return;
    audio[name](...args);
  }

  // Das bewährte Muhen von früher (je nach Anlass etwas anders gestimmt)
  vocal(u, event, chance = 1) {
    if (!u || this.demo || Math.random() > chance) return;
    const st = u.isStier;
    const tune = {
      select: [st ? 0.72 : 1.05, 0.3],
      attack: [st ? 0.7 : 1, 0.4],
      hurt: [st ? 0.8 : 1.15, 0.45],
      death: [st ? 0.55 : 0.75, 0.45],
      drown: [st ? 0.55 : 0.75, 0.45],
    }[event];
    if (tune) audio.moo(tune[0], tune[1]);
  }

  say(u, cat, chance = 1) {
    if (!u || this.demo || Math.random() > chance) return;
    const l = cat === 'hit' && u.isStier && Math.random() < 0.4 ? line('hitStier') : line(cat);
    this.hud.say(u, l);
  }

  startTurn() {
    if (this.disposed || this.phase === 'gameover') return;
    if (this.checkVictory()) return;
    const n = this.teams.length;
    let idx = this.turnIdx;
    let team = null;
    for (let i = 0; i < n; i++) {
      idx = (idx + 1) % n;
      if (this.teams[idx].alive) { team = this.teams[idx]; break; }
    }
    if (!team) { this.gameOver(null); return; }
    if (this.played.has(idx)) {
      this.played.clear();
      this.newRound();
      if (this.phase === 'gameover') return;
    }
    this.played.add(idx);
    this.turnIdx = idx;
    this.team = team;
    let u = null;
    for (let i = 0; i < team.units.length; i++) {
      const c = team.units[(team.next + i) % team.units.length];
      if (c.alive) {
        u = c;
        team.next = (team.units.indexOf(c) + 1) % team.units.length;
        break;
      }
    }
    if (!u) { this.endTurn(); return; }
    this.unit = u;
    this.turnCount++;
    this.addLog(`T${this.turnCount} R${this.round} ${team.short} ${u.name}`);
    this.windChange();
    if (this.rules.crates && this.round > 1 && this.rng.chance(0.3) && this.crates.length < 4) this.spawnCrate();
    this.turnTimer = this.rules.turnTime;
    this.timerWarn = 5;
    u.stamina = 100;
    this.attacked = false;
    this.canSwitch = true;
    this.moved = 0;
    this.tiredSaid = false;
    this.charging = false;
    this.power = 0;
    this.targetPoint = null;
    this.targetCycle = -1;
    this.weapon = u.weapon && u.ammo[u.weapon] !== 0 && u.ammo[u.weapon] !== undefined ? u.weapon : u.defaultWeapon();
    u.setHeld(this.weapon);
    this.phase = team.human ? 'move' : 'ai';
    this.overview = false;
    this.cam.manualZoom = 1;
    this.cam.userTime = 99;
    this.arrow.material.color.set(team.color);
    this.hud.turnStart(this, team, u);
    this.sfx('turnStart', TEAM_BELL[Math.max(0, FACTIONS.indexOf(team.faction)) % TEAM_BELL.length]);
    this.after(0.5, () => {
      if (this.unit === u && u.alive) {
        this.say(u, 'select', 0.65);
        this.vocal(u, 'select');
      }
    });
    if (!team.human) {
      team.ai.takeTurn(u).catch((e) => {
        console.error(e);
        if (!this.disposed && this.phase !== 'gameover') { this.phase = 'ai'; this.endTurn(); }
      });
    }
    if (this.opts.tutorial && team.human && !this.tutorialShown) {
      this.tutorialShown = true;
      this.after(0.8, () => this.hud.tutorial(this));
    }
  }

  newRound() {
    this.round++;
    this.hud.setRound(this.round);
    if (this.round > this.rules.maxRounds) {
      this.hud.announce('Zeit is um!', 'Wer am meisten Lebenspunkte hat, gewinnt.', 2);
      this.gameOver(null, true);
      return;
    }
    if (this.rules.risingWater) {
      const from = this.terrain.waterLevel;
      this.waterAnim = { from, to: from + this.rules.risingWater, t: 0 };
      if (!this.demo) this.hud.announce('Das Wasser steigt!', `Runde ${this.round}`, 1.6);
    }
  }

  windChange() {
    const s = this.rules.wind;
    const a = this.rng.range(0, Math.PI * 2);
    const m = s * this.rng.range(0.1, 1);
    this.wind.x = this.wind.x * 0.35 + Math.sin(a) * m * 0.65;
    this.wind.z = this.wind.z * 0.35 + Math.cos(a) * m * 0.65;
    const l = Math.hypot(this.wind.x, this.wind.z);
    if (l > s && l > 0) { this.wind.x *= s / l; this.wind.z *= s / l; }
  }

  endTurn() {
    if (this.phase === 'turnEnd' || this.phase === 'gameover') return;
    this.phase = 'turnEnd';
    this.charging = false;
    this.power = 0;
    this.targetPoint = null;
    if (this.unit) {
      this.unit.aiming = false;
      this.unit.moving = false;
      this.unit.weapon = this.weapon;
    }
    this.overview = false;
    this.hud.phase(this);
    this.hud.closeWeaponMenu();
    for (const m of this.mines) m.armed = true;
    for (const g of this.gases) {
      for (const u of this.units) {
        if (u.alive && u.getCenter().distanceTo(g.pos) < g.radius + 0.6) {
          this.damageUnit(u, g.dmg, g.owner, null, 'gas');
          this.fx.gasBurst(u.getCenter(), 0.8);
        }
      }
      g.turns--;
    }
    this.gases = this.gases.filter((g) => g.turns > 0);
    this.after(0.35, () => {
      this.settleT2 = 0;
      this.settleWait = 0;
      this.settleCb = () => {
        if (!this.checkVictory()) this.startTurn();
      };
    });
  }

  checkVictory() {
    if (this.phase === 'gameover') return true;
    for (const t of this.teams) t.alive = t.units.some((u) => u.alive);
    const alive = this.teams.filter((t) => t.alive);
    const humans = this.teams.filter((t) => t.human);
    if (alive.length <= 1) { this.gameOver(alive[0] || null); return true; }
    if (humans.length && !humans.some((t) => t.alive)) { this.gameOver(null, true); return true; }
    return false;
  }

  gameOver(winner, byHp = false) {
    if (this.phase === 'gameover') return;
    if (!winner && byHp) {
      let best = -1;
      for (const t of this.teams) {
        const hp = t.units.reduce((s, u) => s + (u.alive ? u.hp : 0), 0);
        if (hp > best) { best = hp; winner = hp > 0 ? t : null; }
      }
    }
    this.phase = 'gameover';
    this.winner = winner;
    this.arrow.visible = false;
    this.hud.phase(this);
    this.hud.closeWeaponMenu();
    this.settleCb = null;
    const anyHuman = this.teams.some((t) => t.human);
    if (winner) {
      const alive = winner.units.filter((u) => u.alive);
      alive.forEach((u, i) => {
        u.cheer = 0.01;
        u.aiming = false;
        if (i < 2) this.after(0.4 + i * 0.6, () => this.say(u, 'victory'));
      });
      this.cam.setMode('orbit', alive[0] || { pos: new V3() }, { dist: 13, pitch: 0.28 });
      this.hud.announce(winner.human && this.teams.filter((t) => t.human).length === 1 ? 'Sieg!' : `${winner.short} gewinnt!`, winner.name, 3.5);
      if (anyHuman) this.sfx(winner.human ? 'victory' : 'defeat');
    } else {
      this.cam.setMode('orbit', { pos: new V3(0, 3, 0) }, { dist: 60, pitch: 0.5 });
      this.hud.announce('Unentschieden!', 'Alle hin. Typisch.', 3.5);
      if (anyHuman) this.sfx('defeat');
    }
    this.after(this.demo ? 4 : 4.8, () => {
      if (this.disposed) return;
      if (this.demo) this.app.onDemoEnd && this.app.onDemoEnd();
      else this.app.onMatchEnd(this.result());
    });
  }

  result() {
    return {
      winner: this.winner ? this.winner.idx : -1,
      rounds: this.round,
      teams: this.teams.map((t) => ({
        idx: t.idx, faction: t.faction.id, name: t.name, color: t.color, human: t.human, alive: t.alive,
        units: t.units.map((u) => ({
          id: u.s.id, name: u.name, alive: u.alive, hp: Math.max(0, Math.round(u.hp)), hpMax: u.hpMax,
          kills: u.stats.kills, dmg: Math.round(u.stats.dmg), dmgTaken: Math.round(u.stats.dmgTaken),
        })),
      })),
    };
  }

  // --- Spieler-Befehle -----------------------------------------------------
  get humanTurn() { return this.team && this.team.human && ['move', 'aim', 'target', 'retreat'].includes(this.phase); }

  cmd(name, arg) {
    if (this.paused || this.disposed) return;
    const u = this.unit;
    if (!this.humanTurn) return;
    switch (name) {
      case 'weaponMenu':
        if (this.phase === 'move' || this.phase === 'aim' || this.phase === 'target') this.hud.openWeaponMenu(this);
        break;
      case 'selectWeapon':
        if (u.ammo[arg] === undefined || u.ammo[arg] === 0) return;
        this.weapon = arg;
        u.weapon = arg;
        u.setHeld(arg);
        this.sfx('click');
        this.enterAim();
        break;
      case 'aim':
        if (this.phase === 'move') this.enterAim();
        break;
      case 'back':
        this.stopTactical();
        if (this.phase === 'aim' || this.phase === 'target') {
          this.phase = 'move';
          this.charging = false;
          this.power = 0;
          u.aiming = false;
          this.targetPoint = null;
          this.overview = false;
          this.hud.phase(this);
        }
        break;
      case 'fireDown': {
        if (this.phase === 'aim') {
          const W = WEAPONS[this.weapon];
          if (W.type === 'ballistic') { this.charging = true; this.power = 0; this.chargeStart = performance.now(); }
          else this.fire();
        } else if (this.phase === 'target' && this.targetPoint) this.fire();
        break;
      }
      case 'fireUp':
        if (this.phase === 'aim' && this.charging) {
          // Kurz antippen = mit der eingestellten Kraft (siehe Einschlagskreis) feuern
          if (performance.now() - (this.chargeStart || 0) < 230) this.fire({ power: this.presetPower() });
          else this.fire();
        }
        break;
      case 'jump':
        if ((this.phase === 'move' || this.phase === 'retreat') && u.jump()) {
          this.sfx('jump');
          this.moved += 1;
          this.canSwitch = false;
        }
        break;
      case 'switch':
        if (this.phase === 'move' && this.canSwitch) this.switchUnit();
        break;
      case 'endTurn':
        if (this.phase === 'move' || this.phase === 'aim' || this.phase === 'target') this.endTurn();
        break;
      case 'nextTarget':
        if (this.phase === 'aim') this.nextTarget();
        break;
      case 'overview':
        if (this.phase === 'move' || this.phase === 'aim') {
          this.overview = !this.overview;
          if (this.overview) { this.cam.setMode('overview', null, { keepTarget: true }); this.cam.goal.copy(u.pos); }
          this.hud.phase(this);
        }
        break;
      default:
        break;
    }
  }

  switchUnit() {
    const team = this.team;
    const alive = team.units.filter((x) => x.alive);
    if (alive.length < 2) return;
    const i = alive.indexOf(this.unit);
    const next = alive[(i + 1) % alive.length];
    this.unit.aiming = false;
    this.unit = next;
    this.targetCycle = -1;
    next.stamina = 100;
    this.weapon = next.weapon && next.ammo[next.weapon] ? next.weapon : next.defaultWeapon();
    next.setHeld(this.weapon);
    team.next = (team.units.indexOf(next) + 1) % team.units.length;
    this.cam.userTime = 99;
    this.hud.turnStart(this, team, next, true);
    this.say(next, 'select', 0.5);
    this.sfx('click');
  }

  pitchMin(W) {
    if (W.type === 'ballistic') return (W.minPitch !== undefined ? W.minPitch : -10) * DEG;
    if (W.type === 'hitscan' || W.type === 'cone') return -50 * DEG;
    return 0;
  }

  pitchMax(W) {
    if (W.type === 'ballistic') return 82 * DEG;
    if (W.type === 'hitscan' || W.type === 'cone') return 60 * DEG;
    return 0;
  }

  enterAim() {
    const u = this.unit;
    const W = WEAPONS[this.weapon];
    if (!W || u.ammo[this.weapon] === 0) return;
    this.hud.closeWeaponMenu();
    this.charging = false;
    this.power = 0;
    if (W.type === 'strike' || W.type === 'jump') {
      this.phase = 'target';
      this.targetPoint = null;
      this.cam.setMode('overview', null, { keepTarget: true });
      this.cam.goal.copy(u.pos);
      this.cam.manualZoom = W.type === 'jump' ? 0.65 : 1;
      this.hud.toast(W.tunnel ? 'Tipp, wo du rauskommen willst (im Kreis, ned unterm Wasser durch).' : W.type === 'jump' ? 'Tipp auf an Landepunkt im Kreis.' : 'Tipp auf das Ziel auf der Karte.');
    } else {
      this.phase = 'aim';
      this.overview = false;
      u.aiming = true;
      if (W.type === 'ballistic') u.aimPitch = clamp(Math.max(u.aimPitch, (W.minPitch || 30) * DEG), this.pitchMin(W), this.pitchMax(W));
      else u.aimPitch = clamp(u.aimPitch, this.pitchMin(W), this.pitchMax(W));
      if (W.type === 'hitscan' && Math.abs(u.aimPitch) > 0.5) u.aimPitch = 0.05;
      if (['heal', 'place', 'melee', 'drive', 'build', 'dig'].includes(W.type)) u.aimPitch = 0;
      // Bauen, Graben, Essen: ka Zielkamera nötig, das Viech bleibt im Bild
      if (['heal', 'build', 'dig'].includes(W.type)) u.aiming = false;
      if (this.usesTactical(W)) { this.app.input.exitLock(); this.startTactical(u, W); } else { this.stopTactical(); this.grabMouse(); }
    }
    this.hud.phase(this);
  }

  // --- Desktop: Maus einfangen und wie am Handy zielen -----------------------
  grabMouse() {
    const inp = this.app.input;
    if (!inp.canLock || !this.humanTurn || this.phase !== 'aim') return;
    inp.requestLock();
    if (!this.mouseHintShown) {
      this.mouseHintShown = true;
      this.hud.toast('🖱️ Maus = zielen · Linksklick = Feuer · Mausrad = Kraft · Rechtsklick = zurück', 4);
    }
  }

  wantsLock() {
    return this.humanTurn && this.phase === 'aim' && !this.paused && !this.overview && !this.hud.weaponMenuOpen && !this.tac;
  }

  // --- Desktop: Wurfwaffen und Traktor per Zeigen & Klicken ----------------------
  usesTactical(W) {
    return !!(this.app.input.canLock && W && (W.type === 'ballistic' || W.type === 'drive'));
  }

  startTactical(u, W) {
    const id = this.weapon;
    this.tac = {
      yaw: u.yaw, ahead: W.type === 'drive' ? 18 : (id === 'panzerfaust' || id === 'moerser') ? 26 : 15,
      arc: 'auto', target: null, lastSolve: 0, solvedAt: null, reach: 'ok', snap: null, hold: false,
      maxR: W.type === 'ballistic' ? this.maxRange(u, W) : 999,
    };
    this.app.input.mouseMoved = 0;
    this.app.canvas.classList.add('tac-cursor');
    if (!this.tacHintShown) {
      this.tacHintShown = true;
      this.hud.toast('🎯 Zeig mit der Maus aufs Ziel und klick – Winkel, Kraft und Wind rechnet das Spiel. W/S = Bogen hoch/flach', 5);
    }
  }

  stopTactical() {
    if (!this.tac) return;
    this.tac = null;
    this.app.canvas.classList.remove('tac-cursor');
  }

  updateTactical(dt) {
    const tac = this.tac;
    if (!tac) return;
    const u = this.unit;
    const W = WEAPONS[this.weapon];
    if (!this.humanTurn || this.phase !== 'aim' || !u || !u.alive || !this.usesTactical(W) || this.overview) {
      this.stopTactical();
      return;
    }
    const inp = this.app.input;
    const w = this.app.width, h = this.app.height;
    // Ansicht drehen: A/D oder Maus am Bildrand
    const ax = inp.axis().x;
    if (ax) tac.yaw -= ax * 1.4 * dt;
    if (inp.mouseX >= 0) {
      if (inp.mouseX < 18) tac.yaw += 1.1 * dt;
      else if (inp.mouseX > w - 18) tac.yaw -= 1.1 * dt;
    }
    if (inp.mouseX < 0 || (tac.hold && inp.mouseMoved < 12)) return;
    if (tac.hold) tac.hold = false;
    const now = this.time;
    if (now - tac.lastSolve < 0.07) return;
    // Mausstrahl ins Gelände
    const nx = (inp.mouseX / w) * 2 - 1, ny = -(inp.mouseY / h) * 2 + 1;
    const r = this.cam.screenRay(nx, ny);
    const hit = this.terrain.raycast(r.origin, r.dir, 700, 0.6);
    if (!hit) return;
    let T = hit.point;
    // In der Nähe eines Gegners? -> einrasten
    tac.snap = null;
    let bestPx = 34;
    for (const e of this.units) {
      if (!e.alive || e.team === u.team) continue;
      const p = this.hud.project(e.getCenter(), this.cam.cam, w, h);
      if (!p) continue;
      const d = Math.hypot(p.x - inp.mouseX, p.y - inp.mouseY);
      if (d < bestPx) { bestPx = d; tac.snap = e; }
    }
    if (tac.snap) T = tac.snap.pos.clone();
    if (tac.solvedAt && tac.solvedAt.distanceTo(T) < 0.25 && tac.solvedArc === tac.arc) return;
    tac.lastSolve = now;
    tac.target = T.clone();
    this.solveTactical(u, W, T);
  }

  solveTactical(u, W, T) {
    const tac = this.tac;
    tac.solvedAt = T.clone();
    tac.solvedArc = tac.arc;
    if (W.type === 'drive') {
      u.yaw = Math.atan2(T.x - u.pos.x, T.z - u.pos.z);
      tac.reach = 'ok';
      return;
    }
    const full = (this.settings.aimHelp || 'full') !== 'off';
    // Ziel außer Reichweite: so weit wie möglich in die Richtung werfen
    const dist = dist2D(u.pos.x, u.pos.z, T.x, T.z);
    const far = dist > tac.maxR + 1;
    let tp = T;
    if (far) {
      const k = Math.max(0, tac.maxR - 0.5) / dist;
      tp = new V3(u.pos.x + (T.x - u.pos.x) * k, 0, u.pos.z + (T.z - u.pos.z) * k);
      tp.y = this.terrain.heightAt(tp.x, tp.z);
    }
    const res = this.aimBallistic(u, W, tp, full && this.settings.aimHelp !== 'short', tac.arc);
    if (res) {
      this.lastPower[this.weapon] = res.power;
      const effR = W.swarm ? W.swarm.range * 0.5 : Math.max(1.5, W.radius * 0.6);
      tac.reach = far ? 'far' : res.err < effR ? 'ok' : 'blocked';
    } else {
      u.yaw = Math.atan2(T.x - u.pos.x, T.z - u.pos.z);
      u.aimPitch = clamp(45 * DEG, this.pitchMin(W), this.pitchMax(W));
      this.lastPower[this.weapon] = 1;
      tac.reach = far ? 'far' : 'blocked';
    }
    this.powerHint = null;
  }

  onLook(dx, dy) {
    if (!this.humanTurn || this.phase !== 'aim') return;
    const u = this.unit;
    const W = WEAPONS[this.weapon];
    const sens = (this.settings.camSens || 1) * (this.cam.fov / 55) * (this.app.input.keys.has('ShiftLeft') || this.app.input.keys.has('ShiftRight') ? 0.3 : 1);
    u.yaw -= dx * 0.0024 * sens;
    u.aimPitch = clamp(u.aimPitch - dy * 0.0021 * sens, this.pitchMin(W), this.pitchMax(W));
  }

  onLockButton(button, down) {
    if (!this.humanTurn) return;
    if (button === 0) this.cmd(down ? 'fireDown' : 'fireUp');
    else if (button === 2 && down) this.cmd('back');
    else if (button === 1 && down) this.cmd('nextTarget');
  }

  onLockChange(on) {
    // Esc beendet den Maus-Fang im Browser -> zurück zum Gehen
    if (!on && this.humanTurn && this.phase === 'aim' && !this.paused && !this.overview && !this.hud.weaponMenuOpen) {
      if (this.charging) { this.charging = false; this.power = 0; }
      this.cmd('back');
    }
  }

  onWheel(dir, e) {
    const W = this.weapon ? WEAPONS[this.weapon] : null;
    if (this.tac) {
      this.tac.ahead = clamp(this.tac.ahead * (dir > 0 ? 1.12 : 0.89), 6, 75);
      return;
    }
    // Beim Zielen mit Wurfwaffen stellt das Mausrad die Kraft ein (Kreis wandert mit)
    if (this.humanTurn && this.phase === 'aim' && W && W.type === 'ballistic' && !this.charging) {
      const fine = e && e.shiftKey ? 0.005 : 0.02;
      this.lastPower[this.weapon] = clamp(this.presetPower() - dir * fine, 0.05, 1);
      this.powerHint = null;
      return;
    }
    this.cam.zoomInput(dir > 0 ? 1.1 : 0.9);
  }

  // Freie Schusslinie für Direktwaffen suchen (Körper, Kopf, Beine)
  aimDirect(u, W, t) {
    for (const dy of [0.95, 1.85, 0.5, 1.4]) {
      const m = u.muzzle();
      const c = new V3(t.pos.x, t.pos.y + dy, t.pos.z);
      u.aimPitch = clamp(Math.atan2(c.y - m.y, dist2D(m.x, m.z, c.x, c.z)), this.pitchMin(W), this.pitchMax(W));
      const hit = this.traceRay(u.muzzle(), u.aimDir(), W.range, u);
      if (hit.unit === t) return true;
    }
    const c = t.getCenter();
    const m = u.muzzle();
    u.aimPitch = clamp(Math.atan2(c.y - m.y, dist2D(m.x, m.z, c.x, c.z)), this.pitchMin(W), this.pitchMax(W));
    return false;
  }

  // Winkel, Kraft und (bei voller Zielhilfe) Windausgleich für Wurfwaffen
  aimBallistic(u, W, tp, full, arc = 'auto') {
    const id = this.weapon;
    const tube = id === 'panzerfaust';
    let order = tube ? [10, 18, 28, 40, 52] : W.minPitch ? [60, 50, 70, 45] : [45, 35, 55, 65, 25];
    if (arc === 'hoch') order = tube ? [35, 45, 55] : [60, 65, 55, 70, 50];
    if (arc === 'flach') order = tube ? [5, 9, 14, 20] : W.minPitch ? [40, 45, 36] : [22, 28, 34, 18, 40];
    const baseYaw = Math.atan2(tp.x - u.pos.x, tp.z - u.pos.z);
    let best = null;
    for (const deg of order) {
      if (W.minPitch !== undefined && deg < W.minPitch) continue;
      u.aimPitch = clamp(deg * DEG, this.pitchMin(W), this.pitchMax(W));
      u.yaw = baseYaw;
      let res = null;
      for (let it = 0; it < (full ? 3 : 1); it++) {
        res = this.solvePower(u, W, tp, full);
        if (!res || !full) break;
        // seitliche Abdrift durch Wind ausgleichen
        const o = u.muzzle();
        const aI = Math.atan2(res.x - o.x, res.z - o.z);
        const aT = Math.atan2(tp.x - o.x, tp.z - o.z);
        let d = aT - aI;
        while (d > Math.PI) d -= Math.PI * 2;
        while (d < -Math.PI) d += Math.PI * 2;
        if (Math.abs(d) < 0.003) break;
        u.yaw += d;
      }
      if (!res) continue;
      if (!best || res.err < best.err) best = { pitch: u.aimPitch, yaw: u.yaw, power: res.power, err: res.err };
      if (res.err < W.radius * 0.45) break;
    }
    if (!best) { u.yaw = baseYaw; return null; }
    u.aimPitch = best.pitch;
    u.yaw = best.yaw;
    return best;
  }

  // Maximale Wurfweite (45°, volle Kraft, ohne Wind) – für Hinweise
  maxRange(u, W) {
    const y0 = u.aimPitch;
    u.aimPitch = clamp(45 * DEG, this.pitchMin(W), this.pitchMax(W));
    const o = u.muzzle();
    const r = simulate(W, o, u.aimDir().multiplyScalar(W.speed), this.envCalm, 8);
    u.aimPitch = y0;
    return Math.round(dist2D(o.x, o.z, r.x, r.z));
  }

  nextTarget() {
    const u = this.unit;
    const W = WEAPONS[this.weapon];
    const enemies = this.units.filter((t) => t.alive && t.team !== u.team);
    if (!enemies.length) return;
    enemies.sort((a, b) => a.pos.distanceTo(u.pos) - b.pos.distanceTo(u.pos));
    // Gegner mit freier Linie bzw. in Reichweite zuerst
    if (W.type === 'hitscan' || W.type === 'cone') {
      const y0 = u.yaw, p0 = u.aimPitch;
      const ok = new Set();
      for (const t of enemies) {
        u.yaw = Math.atan2(t.pos.x - u.pos.x, t.pos.z - u.pos.z);
        if (this.aimDirect(u, W, t)) ok.add(t);
      }
      u.yaw = y0; u.aimPitch = p0;
      enemies.sort((a, b) => (ok.has(b) ? 1 : 0) - (ok.has(a) ? 1 : 0));
    }
    this.targetCycle = ((this.targetCycle ?? -1) + 1) % enemies.length;
    const t = enemies[this.targetCycle];
    u.yaw = Math.atan2(t.pos.x - u.pos.x, t.pos.z - u.pos.z);
    const dist = Math.round(t.pos.distanceTo(u.pos));
    this.powerHint = null;
    if (W.type === 'hitscan' || W.type === 'cone') {
      const free = this.aimDirect(u, W, t);
      this.hud.toast(`Ziel: ${t.name} (${dist} m)${dist > W.range ? ' – z\'weit weg!' : !free ? ' – Deckung im Weg, geh woanders hin!' : ''}`);
    } else if (W.type === 'ballistic') {
      const help = this.settings.aimHelp || 'full';
      if (help !== 'off') {
        // Wespen müssen ned direkt treffen – der Schwarm fliegt den Rest
        let tp = t.pos.clone();
        if (W.swarm) {
          const dx = u.pos.x - t.pos.x, dz = u.pos.z - t.pos.z;
          const l = Math.hypot(dx, dz) || 1;
          const off = clamp(l - 6, 0, W.swarm.range * 0.6);
          tp.x += (dx / l) * off;
          tp.z += (dz / l) * off;
          tp.y = this.terrain.heightAt(tp.x, tp.z);
        }
        const r = this.aimBallistic(u, W, tp, help === 'full');
        const effR = W.swarm ? W.swarm.range * 0.5 : W.radius;
        u.yaw = r ? u.yaw : Math.atan2(t.pos.x - u.pos.x, t.pos.z - u.pos.z);
        if (r && r.err < effR * 1.5) {
          this.lastPower[this.weapon] = r.power;
          this.powerHint = { power: r.power, yaw: u.yaw, pitch: u.aimPitch };
          this.hud.toast(`Ziel: ${t.name} (${dist} m) – 🔥 antippen zum Feuern`);
        } else {
          if (r) this.lastPower[this.weapon] = r.power;
          const mr = this.maxRange(u, W) + (W.swarm ? W.swarm.range : 0);
          this.hud.toast(dist > mr - 2
            ? `${t.name} is ${dist} m weg – ${W.name} schafft nur ca. ${mr} m. Geh näher hin!`
            : `${t.name} (${dist} m): mit ${W.name} schwer zu erwischen – probier an anderen Winkel oder a andere Waffe.`);
        }
      } else {
        u.aimPitch = clamp(45 * DEG, this.pitchMin(W), this.pitchMax(W));
        this.hud.toast(`Ziel: ${t.name} (${dist} m)`);
      }
    } else if (W.type === 'drive') {
      const d = this.simulateDrive(u.pos, u.yaw, u);
      const end = new V3(d.x, d.y + 0.9, d.z);
      const ok = t.getCenter().distanceTo(end) < W.radius * 0.85 && d.type !== 'water';
      this.hud.toast(`Ziel: ${t.name} (${dist} m)${ok ? ' – freie Fahrt!' : d.type === 'water' ? ' – der Traktor landet im Wasser!' : ' – da is was im Weg'}`);
    } else {
      this.hud.toast(`Ziel: ${t.name} (${dist} m)`);
    }
    if (this.tac) {
      const tac = this.tac;
      tac.yaw = u.yaw;
      tac.ahead = clamp(dist * 0.75, 8, 70);
      tac.hold = true;
      this.app.input.mouseMoved = 0;
      tac.target = t.pos.clone();
      tac.solvedAt = t.pos.clone();
      tac.solvedArc = tac.arc;
      tac.reach = this.powerHint || W.type === 'drive' ? 'ok' : 'far';
    }
    this.sfx('click');
  }

  presetPower() { return this.lastPower[this.weapon] || 0.6; }

  // Kraft, mit der ein Wurf bei aktuellem Winkel am Ziel landet (Binärsuche)
  solvePower(u, W, target, withWind) {
    const env = withWind ? this.env : this.envCalm;
    env.owner = u;
    const o = u.muzzle();
    const fx = Math.sin(u.yaw), fz = Math.cos(u.yaw);
    const want = (target.x - o.x) * fx + (target.z - o.z) * fz;
    const dir = u.aimDir();
    let last = null;
    const along = (pw) => {
      last = simulate(W, o, dir.clone().multiplyScalar(W.speed * pw), env, 8);
      return (last.x - o.x) * fx + (last.z - o.z) * fz;
    };
    let res = null;
    if (along(1) >= want - W.radius * 0.5) {
      let lo = 0.04, hi = 1;
      for (let i = 0; i < 16; i++) {
        const m = (lo + hi) / 2;
        if (along(m) < want) lo = m; else hi = m;
      }
      const power = (lo + hi) / 2;
      along(power);
      const bad = last.type === 'water' || last.type === 'gone' || last.type === 'timeout';
      const err = Math.hypot(last.x - target.x, last.z - target.z) + (bad ? 50 : 0) + Math.max(0, Math.abs(last.y - target.y) - 1.5);
      res = { power, err, x: last.x, z: last.z };
    }
    env.owner = null;
    return res;
  }

  onTap(nx, ny, e) {
    if (this.humanTurn && this.phase === 'aim' && this.tac && e) {
      if (e.button === 2) { this.cmd('back'); return; }
      if (e.pointerType === 'mouse') this.updateTactical(1);
      this.fire({ power: this.presetPower() });
      return;
    }
    if (this.humanTurn && e && e.pointerType === 'mouse') {
      if (this.phase === 'aim') { if (e.button === 2) this.cmd('back'); else this.grabMouse(); return; }
      if (this.phase === 'move' && e.button === 2) { this.cmd('aim'); return; }
    }
    if (!this.humanTurn || this.phase !== 'target') return;
    const W = WEAPONS[this.weapon];
    const r = this.cam.screenRay(nx, ny);
    const hit = this.terrain.raycast(r.origin, r.dir, 700, 0.6);
    if (!hit) return;
    const p = hit.point;
    if (W.type === 'jump') {
      const d = dist2D(p.x, p.z, this.unit.pos.x, this.unit.pos.z);
      if (d > W.range) { this.hud.toast('Z\'weit weg! Nur innerhalb vom Kreis.'); return; }
      if (p.y < this.terrain.waterLevel + 0.3) { this.hud.toast(W.tunnel ? 'Im Wasser kummst ned raus.' : 'Ins Wasser springen? Na sicher ned.'); return; }
      if (W.tunnel) {
        const why = this.forts.tunnelBlocked(this.unit.pos, p);
        if (why) { this.hud.toast(why); return; }
      }
    }
    if (this.targetPoint && dist2D(p.x, p.z, this.targetPoint.x, this.targetPoint.z) < 2.5) {
      this.fire();
      return;
    }
    this.targetPoint = p.clone();
    this.sfx('click');
    this.hud.phase(this);
  }

  onDrag(dx, dy, button, pointerType) {
    if (this.disposed) return;
    const sens = this.settings.camSens || 1;
    const u = this.unit;
    if (this.tac && this.humanTurn && this.phase === 'aim') {
      this.tac.yaw -= dx * 0.005 * sens;
      this.tac.ahead = clamp(this.tac.ahead + dy * 0.08, 6, 75);
      return;
    }
    if (this.humanTurn && this.phase === 'aim' && (pointerType !== 'mouse' || button === 0)) {
      const W = WEAPONS[this.weapon];
      const zk = this.cam.fov / 55; // im Fernrohr feiner
      u.yaw -= dx * 0.0045 * sens * zk;
      u.aimPitch = clamp(u.aimPitch - dy * 0.0035 * sens * zk, this.pitchMin(W), this.pitchMax(W));
      return;
    }
    if (this.cam.mode === 'overview') { this.cam.pan(dx, dy); return; }
    this.cam.orbitInput(dx * 0.006 * sens, dy * 0.004 * sens);
  }

  onKey(code, down) {
    if (!this.humanTurn) return;
    if (!down) {
      if (code === 'Space' && this.phase === 'aim') this.cmd('fireUp');
      return;
    }
    switch (code) {
      case 'Space':
        if (this.phase === 'move' || this.phase === 'retreat') this.cmd('jump');
        else if (this.phase === 'aim') this.cmd('fireDown');
        else if (this.phase === 'target') this.cmd('fireDown');
        break;
      case 'Enter':
      case 'KeyF':
        if (this.phase === 'move') this.cmd('aim');
        else if (this.phase === 'aim') {
          if (WEAPONS[this.weapon].type === 'ballistic') this.fire({ power: this.presetPower() });
          else this.cmd('fireDown');
        } else if (this.phase === 'target') this.cmd('fireDown');
        break;
      case 'KeyQ':
      case 'KeyR':
        this.hud.toggleWeaponMenu(this);
        break;
      case 'Tab':
      case 'KeyE':
        if (this.phase === 'move') this.cmd('switch');
        else if (this.phase === 'aim') this.cmd('nextTarget');
        break;
      case 'Escape':
        if (this.phase === 'aim' || this.phase === 'target') this.cmd('back');
        break;
      case 'Backspace':
      case 'KeyX':
        this.cmd('endTurn');
        break;
      case 'KeyM':
        this.cmd('overview');
        break;
      case 'KeyW':
      case 'ArrowUp':
      case 'KeyS':
      case 'ArrowDown':
        if (this.tac && WEAPONS[this.weapon].type === 'ballistic') {
          const up = code === 'KeyW' || code === 'ArrowUp';
          const order = ['flach', 'auto', 'hoch'];
          const i = clamp(order.indexOf(this.tac.arc) + (up ? 1 : -1), 0, 2);
          this.tac.arc = order[i];
          this.tac.lastSolve = 0;
          if (this.tac.target) this.solveTactical(this.unit, WEAPONS[this.weapon], this.tac.target);
          this.hud.toast({ flach: 'Flacher Bogen', auto: 'Bogen: automatisch', hoch: 'Hoher Bogen' }[this.tac.arc], 1.2);
        }
        break;
      default:
        if (code.startsWith('Digit')) {
          const n = parseInt(code.slice(5), 10);
          const list = this.unit.weapons().filter((id) => this.unit.ammo[id] !== 0);
          if (list[n - 1]) this.cmd('selectWeapon', list[n - 1]);
        }
    }
  }

  // --- Feuern ---------------------------------------------------------------
  fire(params = {}) {
    const u = this.unit;
    if (!u || !u.alive) return Promise.resolve();
    if (!['aim', 'target', 'ai'].includes(this.phase)) return Promise.resolve();
    const id = this.weapon;
    const W = WEAPONS[id];
    if (!W || u.ammo[id] === 0 || u.ammo[id] === undefined) return Promise.resolve();
    if (params.yaw !== undefined) u.yaw = params.yaw;
    if (params.pitch !== undefined) u.aimPitch = params.pitch;
    const power = params.power !== undefined ? params.power : this.power;
    const target = params.target || this.targetPoint;
    if ((W.type === 'strike' || W.type === 'jump') && !target) return Promise.resolve();
    // Bauen/Graben nur, wo's geht – sonst kost's nix
    if (W.type === 'build' || W.type === 'dig') {
      const why = W.type === 'build' ? this.forts.canBuildAt(u.pos.x, u.pos.z)
        : u.dug ? 'Du steckst eh scho im Loch.'
        : this.world.onDeck(u.pos.x, u.pos.z, 0.3) ? 'Durch a Brückn grabt ma ned.'
        : this.terrain.heightAt(u.pos.x, u.pos.z) < this.terrain.waterLevel + 0.4 ? 'Im Wasser? Do wird\'s a Schlammbad.' : null;
      if (why) {
        this.hud.toast(why);
        return Promise.resolve();
      }
    }
    if (u.ammo[id] > 0) u.ammo[id]--;
    this.charging = false;
    this.power = 0;
    this.attacked = true;
    this.canSwitch = false;
    this.phase = 'resolve';
    this.resolveT = 0;
    this.settleT = 0;
    this.shot = { weapon: id, enemyDmg: 0, kills: 0, selfDmg: 0, offensive: !['heal', 'jump', 'place', 'build', 'dig'].includes(W.type), blunder: !!params.blunder };
    this.marker.visible = false;
    this.rangeRing.visible = false;
    this.overview = false;
    this.hud.phase(this);
    this.hud.closeWeaponMenu();
    u.weapon = id;
    this.addLog(`  fire ${id} pow=${(power || 0).toFixed(2)}`);
    if (!['heal', 'jump', 'place', 'build', 'dig'].includes(W.type)) this.say(u, 'fire', 0.4);
    switch (W.type) {
      case 'hitscan': this.fireHitscan(u, W, id); break;
      case 'ballistic': this.fireBallistic(u, W, id, power); break;
      case 'melee': this.fireMelee(u, W); break;
      case 'cone': this.fireCone(u, W); break;
      case 'place': this.firePlace(u, W, id); break;
      case 'heal': this.fireHeal(u, W); break;
      case 'strike': this.fireStrike(u, W, id, target); break;
      case 'jump': this.fireJump(u, W, target); break;
      case 'drive': this.fireDrive(u, W); break;
      case 'build': this.fireBuild(u, W); break;
      case 'dig': this.fireDig(u, W); break;
      default: break;
    }
    return new Promise((res) => { this._resolveWaiter = res; });
  }

  fireHitscan(u, W, id) {
    this.busy++;
    const shots = W.shots || 1;
    const yaw0 = u.yaw, pitch0 = u.aimPitch;
    for (let s = 0; s < shots; s++) {
      this.after(0.12 + s * (W.interval || 0), () => {
        this.hitscanShot(u, W, id, yaw0, pitch0);
        if (s === shots - 1) this.after(0.35, () => { this.busy--; });
      });
    }
  }

  hitscanShot(u, W, id, yaw, pitch) {
    if (!u.alive) return;
    const origin = u.muzzle(new V3(), yaw, pitch);
    const dir0 = u.aimDir(new V3(), yaw, pitch);
    this.fx.muzzle(origin, dir0);
    this.sfx('shot', id);
    u.squash = Math.max(u.squash, 0.12);
    const pellets = W.pellets || 1;
    for (let k = 0; k < pellets; k++) {
      const sp = (W.spread || 0) * DEG;
      const dir = u.aimDir(new V3(), yaw + gauss() * sp * 0.6, pitch + gauss() * sp * 0.6);
      const hit = this.traceRay(origin, dir, W.range, u);
      this.fx.tracer(origin, hit.point);
      if (hit.unit) {
        let dmg = W.dmg;
        if (hit.dist > W.range * 0.6) dmg *= 0.75;
        if (hit.head) {
          dmg *= 1.6;
          if (W.zoom && !this.demo) this.hud.announce(pick(ANNOUNCE.headshot), '', 1.4);
        }
        this.fx.milk(hit.point);
        if (dmg > 25) {
          hit.unit.impulse(dir.clone().multiplyScalar(3.5));
          hit.unit.lastHitBy = u;
          hit.unit.lastHitTime = this.time;
        }
        this.damageUnit(hit.unit, dmg, u, null, 'shot');
      } else {
        this.fx.impactDust(hit.point, hit.prop ? undefined : this.terrain.colors.dirt);
        if (hit.prop && hit.prop.shed) this.forts.damage(hit.prop.shed, W.dmg * 0.8, u);
      }
    }
  }

  traceRay(origin, dir, range, ignore) {
    let best = range;
    let res = { dist: range, point: origin.clone().addScaledVector(dir, range) };
    for (const t of this.units) {
      if (!t.alive || t === ignore) continue;
      if (t.scripted && t.scripted.tunnel && t.tunnelDepth > 1.5) continue;
      for (let part = 0; part < 2; part++) {
        // Eingegraben: nur mehr da Schädl schaut raus
        if (part === 0 && t.dug) continue;
        const cy = (part ? 1.85 : 0.95) - t.digDepth, r = part ? 0.34 : 0.56;
        const ox = origin.x - t.pos.x, oy = origin.y - (t.pos.y + cy), oz = origin.z - t.pos.z;
        const b = ox * dir.x + oy * dir.y + oz * dir.z;
        const c = ox * ox + oy * oy + oz * oz - r * r;
        const disc = b * b - c;
        if (disc < 0) continue;
        const tt = -b - Math.sqrt(disc);
        if (tt > 0 && tt < best) {
          best = tt;
          res = { dist: tt, unit: t, head: part === 1, point: origin.clone().addScaledVector(dir, tt) };
        }
      }
    }
    for (const o of this.world.obstacles) {
      if (!o.solid) continue;
      const ox = origin.x - o.x, oz = origin.z - o.z;
      const a = dir.x * dir.x + dir.z * dir.z;
      if (a < 1e-6) continue;
      const rr = (o.r + o.pr) * 0.5;
      const b = 2 * (ox * dir.x + oz * dir.z), c = ox * ox + oz * oz - rr * rr;
      const disc = b * b - 4 * a * c;
      if (disc < 0) continue;
      const tt = (-b - Math.sqrt(disc)) / (2 * a);
      if (tt > 0 && tt < best) {
        const y = origin.y + dir.y * tt;
        if (y > o.y0 && y < (o.rayTop !== undefined ? o.rayTop : o.top)) {
          best = tt;
          res = { dist: tt, prop: o, point: origin.clone().addScaledVector(dir, tt) };
        }
      }
    }
    const th = this.terrain.raycast(origin, dir, best, 0.3);
    if (th && th.t < best) res = { dist: th.t, terrain: true, point: th.point };
    // Im Verschlag schützen die Bretter den ganzen Körper, nur da Schädl schaut raus
    if (res.unit && !res.head) {
      const sh = this.forts.shedFor(res.unit);
      if (sh && !(ignore && this.forts.shedFor(ignore) === sh)) res = { dist: res.dist, prop: sh.ob, point: res.point };
    }
    return res;
  }

  fireBallistic(u, W, id, power) {
    const p = clamp(power, 0.06, 1);
    const dir = u.aimDir();
    const origin = u.muzzle();
    const vel = dir.clone().multiplyScalar(W.speed * p);
    if (u.team.human) this.lastPower[id] = p;
    if (W.throw) {
      u.throwAnim = 1;
      this.sfx('throwSnd');
      u.model.ball.visible = false;
    } else if (id === 'panzerfaust') {
      this.sfx('whoosh');
      this.fx.muzzle(origin, dir);
    } else {
      this.sfx('thump');
      this.fx.muzzle(origin, dir);
    }
    this.projectiles.push(new Projectile(this, W, id, origin, vel, u, { scale: id === 'heiligekuh' ? 1.5 : 1 }));
  }

  fireMelee(u, W) {
    this.busy++;
    u.lunge = 1;
    const f = u.forward();
    this.after(0.18, () => {
      let hitAny = false;
      for (const t of this.units) {
        if (!t.alive || t === u) continue;
        const dx = t.pos.x - u.pos.x, dz = t.pos.z - u.pos.z;
        const d = Math.hypot(dx, dz);
        if (d > W.range || Math.abs(t.pos.y - u.pos.y) > 1.6) continue;
        const cos = (dx * f.x + dz * f.z) / (d || 1);
        if (cos < Math.cos(60 * DEG)) continue;
        hitAny = true;
        const dmg = u.isStier ? W.dmgStier : W.dmg;
        const k = W.knock * (u.isStier ? 1.3 : 1);
        t.impulse(new V3(f.x * k, 4.5, f.z * k));
        t.lastHitBy = u;
        t.lastHitTime = this.time;
        this.damageUnit(t, dmg, u, null, 'melee');
        this.fx.stars(t.getHead());
      }
      this.sfx(hitAny ? 'hit' : 'throwSnd');
      if (hitAny) this.vocal(u, 'attack');
      this.after(0.45, () => { this.busy--; });
    });
  }

  fireCone(u, W) {
    this.busy++;
    this.sfx('flame');
    const origin = u.muzzle();
    const dir = u.aimDir();
    let t = 0;
    const tick = () => {
      this.fx.flame(origin, dir, W.range);
      t += 0.05;
      if (t < 0.9) this.after(0.05, tick);
    };
    tick();
    this.after(0.35, () => {
      for (const tu of this.units) {
        if (!tu.alive || tu === u) continue;
        const c = tu.getCenter().clone();
        const v = c.clone().sub(origin);
        const d = v.length();
        if (d > W.range + 0.6) continue;
        if (v.angleTo(dir) > W.angle * DEG) continue;
        if (!this.terrain.lineOfSight(origin, c, 0)) continue;
        tu.burnT = 2.2;
        tu.impulse(dir.clone().multiplyScalar(2.5).setY(2.5));
        tu.lastHitBy = u;
        tu.lastHitTime = this.time;
        this.damageUnit(tu, W.dmg * (1 - (0.4 * d) / W.range), u, null, 'fire');
      }
      for (let s = 2; s <= W.range; s += 2) {
        const p = origin.clone().addScaledVector(dir, s);
        this.world.destroyInRadius(p.x, p.y, p.z, 1.3, this.fx);
      }
      const mid = origin.clone().addScaledVector(dir, W.range * 0.6);
      this.terrain.scorchAt(mid.x, mid.z, W.range * 0.5, 0.6);
    });
    this.after(1.15, () => { this.busy--; });
  }

  firePlace(u, W, id) {
    const f = u.forward();
    const p = new V3(u.pos.x + f.x * 1.1, 0, u.pos.z + f.z * 1.1);
    p.y = this.terrain.heightAt(p.x, p.z);
    u.lunge = 0.5;
    this.sfx('click');
    if (p.y < this.terrain.waterLevel) {
      this.fx.splash(new V3(p.x, this.terrain.waterLevel, p.z), 0.5);
      this.sfx('splash');
      return;
    }
    if (id === 'mine') {
      this.addMine(p, u, false);
      this.hud.toast('Kuhfladen-Mine liegt. Scharf ab der nächsten Runde.');
    } else {
      const mesh = new THREE.Mesh(itemGeometry('tnt'), materials().item);
      mesh.position.copy(p);
      mesh.rotation.y = u.yaw;
      mesh.castShadow = true;
      this.scene.add(mesh);
      this.tnts.push({ pos: p, mesh, t: W.fuse, owner: u, W });
      // Rückzug erlauben
      if (this.team.human) {
        this.phase = 'retreat';
        u.stamina = Math.max(u.stamina, 40);
        this.hud.phase(this);
        this.hud.toast('Lauf, Forrest, lauf!');
      }
    }
  }

  heal(unit, amt) {
    const before = unit.hp;
    unit.hp = Math.min(unit.hpMax, unit.hp + amt);
    const got = Math.round(unit.hp - before);
    this.fx.heal(unit.pos);
    if (got > 0) this.hud.floatText(unit.getHead().clone(), `+${got}`, '#5dff6a');
    this.hud.updateTeams(this);
  }

  fireHeal(u, W) {
    if (W.area) {
      this.fx.healRing(u.pos, W.area);
      for (const t of this.units) {
        if (t.alive && t.team === u.team && t.pos.distanceTo(u.pos) <= W.area) this.heal(t, W.amount);
      }
    } else {
      this.heal(u, W.amount);
    }
    this.sfx('heal');
    this.say(u, 'heal', 0.9);
  }

  fireStrike(u, W, id, target) {
    this.busy++;
    if (id === 'haubitze') {
      if (!this.demo) this.hud.announce('Haubitzenfeuer!', 'Kopf einziehen!', 1.3);
      for (let i = 0; i < W.shells; i++) {
        this.after(0.9 + i * 0.45, () => {
          const sx = target.x + this.rng.range(-W.scatter, W.scatter);
          const sz = target.z + this.rng.range(-W.scatter, W.scatter);
          const sW = { impact: true, radius: W.radius, dmg: W.dmg, wind: 0.1, mesh: 'shell' };
          this.projectiles.push(new Projectile(this, sW, 'shell', new V3(sx - 6, target.y + 55, sz), new V3(4, -40, 0), u, { mesh: 'shell', align: true }));
          this.sfx('whoosh');
          if (i === W.shells - 1) this.after(0.3, () => { this.busy--; });
        });
      }
      return;
    }
    // Abfangjäger
    const dud = this.rng.chance(W.dudChance);
    const yaw = this.cam.yaw + Math.PI;
    const fwd = new V3(Math.sin(yaw), 0, Math.cos(yaw));
    const alt = target.y + 26;
    const start = target.clone().addScaledVector(fwd, -130);
    start.y = alt;
    const mesh = new THREE.Mesh(itemGeometry('plane'), materials().item);
    mesh.castShadow = true;
    mesh.position.copy(start);
    mesh.lookAt(start.clone().add(fwd));
    this.scene.add(mesh);
    const speed = 62;
    const bombs = [];
    if (!dud) {
      const vf = 9, vy0 = -5;
      const H = alt - target.y;
      const tf = (-vy0 * -1 + Math.sqrt(vy0 * vy0 + 2 * GRAVITY * H)) / GRAVITY;
      const drift = vf * tf;
      for (let i = 0; i < W.bombs; i++) {
        const off = (i - (W.bombs - 1) / 2) * W.spacing;
        bombs.push({ at: 130 + off - drift, done: false });
      }
    }
    this.planes.push({ mesh, start, fwd, speed, t: 0, dur: 260 / speed, bombs, W, owner: u, dud });
    this.sfx('plane');
    this.busy--;
  }

  fireBuild(u) {
    this.busy++;
    this.forts.build(u);
    u.lunge = 0.6;
    this.say(u, 'build', 0.9);
    for (let i = 0; i < 4; i++) this.after(0.08 + i * 0.22, () => this.sfx('hammer', i));
    this.after(1.1, () => { this.busy--; });
    if (!this.demo && u.team.human) this.hud.toast('Verschlag steht! Kugeln und Splitter treffen jetzt zuerst die Bretter.', 2.6);
  }

  fireDig(u) {
    this.busy++;
    this.forts.dig(u);
    this.sfx('dig');
    this.say(u, 'dig', 0.9);
    this.after(0.35, () => this.sfx('dig'));
    this.after(0.9, () => { this.busy--; });
    if (!this.demo && u.team.human) this.hud.toast('Eingegraben! Wer weggeht, steigt wieder aus.', 2.4);
  }

  fireJump(u, W, target) {
    if (W.tunnel) {
      const d = dist2D(target.x, target.z, u.pos.x, u.pos.z);
      u.yaw = Math.atan2(target.x - u.pos.x, target.z - u.pos.z);
      u.startTunnel(new V3(target.x, this.terrain.heightAt(target.x, target.z), target.z), 1.3 + d / 8);
      this.sfx('dig');
      this.say(u, 'tunnel', 0.9);
      return;
    }
    const d = dist2D(target.x, target.z, u.pos.x, u.pos.z);
    const dur = clamp(1.4 + d / 20, 1.4, 3.2);
    u.yaw = Math.atan2(target.x - u.pos.x, target.z - u.pos.z);
    u.startFlight(new V3(target.x, this.terrain.heightAt(target.x, target.z), target.z), dur);
    this.sfx('jump');
  }

  // --- Treffer & Schaden -------------------------------------------------
  // --- Mistgabel ------------------------------------------------------------
  forkHit(p, r) {
    const W = p.W;
    if (r.type === 'unit') {
      const t = r.unit;
      const dir = p.vel.clone().setY(0).normalize();
      t.impulse(dir.multiplyScalar(4).setY(3));
      t.lastHitBy = p.owner;
      t.lastHitTime = this.time;
      this.damageUnit(t, W.dmg, p.owner, null, 'fork');
      this.fx.stars(t.getHead());
      this.sfx('hit');
      this.vocal(t, 'hurt');
    } else {
      // bleibt im Boden (oder Baum) stecken
      const m = new THREE.Mesh(itemGeometry('gabel'), materials().item);
      m.position.copy(p.pos);
      m.quaternion.copy(p.mesh.quaternion);
      m.castShadow = true;
      this.scene.add(m);
      this.stuck.push({ mesh: m, t: 10 });
      this.fx.impactDust(p.pos, this.terrain.colors.dirt);
      this.sfx('thump');
    }
    this.lastEvent = { pos: p.pos.clone(), t: this.time };
  }

  // --- Wespenschwarm -----------------------------------------------------------
  updateSwarms(dt) {
    for (const sw of this.swarms) {
      const S = sw.W.swarm;
      sw.t += dt;
      if (sw.hitT >= 0) {
        sw.hitT += dt;
        sw.pos.y += dt * 1.5;
        if (sw.hitT > 1.1) sw.done = true;
      } else {
        if (!sw.target || !sw.target.alive) {
          let best = null, bd = S.range * 1.3;
          for (const u of this.units) {
            if (!u.alive || (sw.owner && u.team === sw.owner.team)) continue;
            const d = u.getCenter().distanceTo(sw.pos);
            if (d < bd) { bd = d; best = u; }
          }
          sw.target = best;
        }
        if (sw.target) {
          const c = sw.target.getCenter();
          const to = c.clone().sub(sw.pos);
          const d = to.length();
          to.multiplyScalar(S.speed / Math.max(d, 0.001));
          sw.vel.lerp(to, 1 - Math.exp(-dt * 3));
          sw.pos.addScaledVector(sw.vel, dt);
          const g = this.terrain.heightAt(sw.pos.x, sw.pos.z) + 0.6;
          if (sw.pos.y < g) sw.pos.y = g;
          if (d < 0.9) {
            const t = sw.target;
            this.damageUnit(t, S.dmg, sw.owner, null, 'sting');
            t.squash = 1;
            if (t.alive) this.say(t, 'stung', 0.9);
            this.sfx('sting');
            sw.hitT = 0;
            this.lastEvent = { pos: c.clone(), t: this.time };
          }
        } else {
          sw.pos.y += dt * 0.6;
          if (sw.t > 2.5) sw.done = true;
        }
        if (sw.t > S.life) sw.done = true;
      }
      // Optik & Ton
      const n = sw.hitT >= 0 ? 3 : 10;
      for (let i = 0; i < n; i++) {
        const c = Math.random() < 0.5 ? SWARM_A : SWARM_B;
        this.fx.norm.spawn(sw.pos.x + (Math.random() - 0.5) * 1.2, sw.pos.y + (Math.random() - 0.5) * 0.9, sw.pos.z + (Math.random() - 0.5) * 1.2,
          (Math.random() - 0.5) * 4, (Math.random() - 0.5) * 3, (Math.random() - 0.5) * 4, 0.3, 0.2, 0.15, c, c, 1, 0, 2);
      }
      this.sfx('buzz');
    }
    if (this.swarms.some((sw) => sw.done)) this.swarms = this.swarms.filter((sw) => !sw.done);
  }

  // --- Amok-Traktor ---------------------------------------------------------------
  driveStep(s, W) {
    const T = this.terrain;
    const dt = DSTEP;
    s.t += dt;
    const fx = Math.sin(s.yaw), fz = Math.cos(s.yaw);
    const step = W.speed * dt;
    const nx = s.x + fx * step, nz = s.z + fz * step;
    const nh = T.heightAt(nx, nz);
    if (s.vy === 0 && (nh - s.y) / step > 1.3) return 'wall';
    s.x = nx; s.z = nz;
    if (nh < s.y - 0.3 || s.vy !== 0) {
      s.vy -= GRAVITY * dt;
      s.y += s.vy * dt;
      if (s.y <= nh) { s.y = nh; s.vy = 0; }
    } else {
      s.y = nh;
    }
    if (s.y < T.waterLevel - 0.35) return 'water';
    for (const u of this.units) {
      if (!u.alive || (u === s.owner && s.t < 0.9)) continue;
      if (dist2D(u.pos.x, u.pos.z, s.x, s.z) < 1.25 && Math.abs(u.pos.y - s.y) < 1.8) return 'unit';
    }
    for (const o of this.world.obstaclesNear(s.x, s.z)) {
      if (!o.solid) continue;
      // aus dem eigenen Verschlag fahrt er raus
      if (o.shed && s.owner && dist2D(o.x, o.z, s.owner.pos.x, s.owner.pos.z) < o.pr) continue;
      if (dist2D(o.x, o.z, s.x, s.z) < o.r + 0.85 && s.y < o.top && s.y + 1.2 > o.y0) return 'prop';
    }
    if (s.t >= W.time) return 'time';
    return null;
  }

  simulateDrive(from, yaw, owner, path = null) {
    const W = WEAPONS.traktor;
    const s = { x: from.x + Math.sin(yaw) * 1.4, y: 0, z: from.z + Math.cos(yaw) * 1.4, yaw, t: 0, vy: 0, owner };
    s.y = this.terrain.heightAt(s.x, s.z);
    for (let i = 0; i < 400; i++) {
      const r = this.driveStep(s, W);
      if (path && i % 4 === 0) path.push(s.x, s.y + 0.35, s.z);
      if (r) return { x: s.x, y: s.y, z: s.z, type: r };
    }
    return { x: s.x, y: s.y, z: s.z, type: 'time' };
  }

  fireDrive(u, W) {
    const s = { x: u.pos.x + Math.sin(u.yaw) * 1.4, y: 0, z: u.pos.z + Math.cos(u.yaw) * 1.4, yaw: u.yaw, t: 0, vy: 0, owner: u };
    s.y = this.terrain.heightAt(s.x, s.z);
    const mesh = new THREE.Mesh(itemGeometry('traktor'), materials().item);
    mesh.castShadow = true;
    this.scene.add(mesh);
    this.tractors.push({ s, W, mesh, acc: 0, pos: new V3(s.x, s.y + 1, s.z), vel: new V3(), smokeT: 0 });
    u.lunge = 0.5;
    this.say(u, 'traktor', 0.8);
    this.sfx('engine');
  }

  updateTractors(dt) {
    for (const tr of this.tractors) {
      const s = tr.s;
      tr.acc += dt;
      let res = null;
      while (tr.acc >= DSTEP && !res) {
        tr.acc -= DSTEP;
        res = this.driveStep(s, tr.W);
      }
      const T = this.terrain;
      const fx = Math.sin(s.yaw), fz = Math.cos(s.yaw);
      const hA = T.heightAt(s.x + fx, s.z + fz), hB = T.heightAt(s.x - fx, s.z - fz);
      tr.mesh.position.set(s.x, s.y, s.z);
      tr.mesh.rotation.set(-Math.atan2(hA - hB, 2) + Math.sin(this.time * 30) * 0.015, s.yaw, Math.sin(this.time * 23) * 0.02, 'YXZ');
      tr.pos.set(s.x, s.y + 1, s.z);
      tr.vel.set(fx * tr.W.speed, 0, fz * tr.W.speed);
      tr.smokeT -= dt;
      if (tr.smokeT <= 0) {
        tr.smokeT = 0.07;
        const ex = new V3(0.27, 1.85, 0.75).applyEuler(tr.mesh.rotation).add(tr.mesh.position);
        this.fx.norm.spawn(ex.x, ex.y, ex.z, (Math.random() - 0.5) * 0.4, 1.2, (Math.random() - 0.5) * 0.4, 1.0, 0.15, 0.7, SMOKE_D, SMOKE_L, 0.7, -0.3, 1);
        this.fx.impactDust(new V3(s.x - fx * 0.6, s.y, s.z - fz * 0.6), this.terrain.colors.dirt);
      }
      this.sfx('engine');
      if (res) {
        tr.done = true;
        this.scene.remove(tr.mesh);
        tr.mesh.geometry.dispose();
        if (res === 'water') {
          this.fx.splash(new V3(s.x, T.waterLevel, s.z), 2);
          this.sfx('splash');
          if (!this.demo) this.hud.toast('Da Traktor geht baden. Blubb.');
          this.lastEvent = { pos: new V3(s.x, T.waterLevel, s.z), t: this.time };
        } else {
          this.explode(new V3(s.x, s.y + 0.8, s.z), tr.W.radius, tr.W.dmg, s.owner);
          this.fx.spawnDebris(s.x, s.y + 0.5, s.z, new THREE.Color('#2e7d32'), 10, 9);
        }
      }
    }
    if (this.tractors.some((t) => t.done)) this.tractors = this.tractors.filter((t) => !t.done);
  }

  onProjectileHit(p, r) {
    const W = p.W;
    const pos = p.pos.clone();
    if (r.type === 'gone' || r.type === 'timeout') return;
    if (r.type === 'water') {
      this.fx.splash(new V3(pos.x, this.terrain.waterLevel, pos.z), W.radius > 5 ? 2 : 1);
      this.sfx('splash');
      this.lastEvent = { pos: new V3(pos.x, this.terrain.waterLevel, pos.z), t: this.time };
      return;
    }
    if (W.pierce) { this.forkHit(p, r); return; }
    if (W.swarm) {
      this.fx.impactDust(pos, new THREE.Color('#c9b892'));
      this.fx.spawnDebris(pos.x, pos.y, pos.z, new THREE.Color('#c9b892'), 6, 3);
      if (r.type === 'unit') this.damageUnit(r.unit, W.dmg, p.owner, null, 'shot');
      this.swarms.push({ pos: pos.clone().setY(pos.y + 0.8), vel: new V3(0, 1, 0), t: 0, W, owner: p.owner, target: null, hitT: -1 });
      this.sfx('buzz');
      this.lastEvent = { pos: pos.clone(), t: this.time };
      return;
    }
    if (W.gas) {
      this.explode(pos, W.radius, W.dmg, p.owner, { craterMul: 0.25, knock: 3 });
      const g = { pos: new V3(pos.x, this.terrain.heightAt(pos.x, pos.z) + 0.7, pos.z), radius: W.gas.radius, dmg: W.gas.dmg, turns: W.gas.turns, owner: p.owner, emit: 0 };
      this.gases.push(g);
      this.fx.gasBurst(g.pos, g.radius);
      for (const u of this.units) {
        if (u.alive && u.getCenter().distanceTo(g.pos) < g.radius) this.damageUnit(u, W.gas.dmg, p.owner, null, 'gas');
      }
      return;
    }
    this.explode(pos, W.radius, W.dmg, p.owner);
    if (W.cluster) {
      const c = W.cluster;
      for (let i = 0; i < c.n; i++) {
        const a = (i / c.n) * Math.PI * 2 + Math.random();
        const sp = 3 + Math.random() * 2.5;
        const cW = { fuse: 1.0 + i * 0.18, bounce: 0.3, radius: c.radius, dmg: c.dmg, wind: 0.2, mesh: 'granate' };
        this.projectiles.push(new Projectile(this, cW, 'cluster', new V3(pos.x, pos.y + 0.6, pos.z), new V3(Math.cos(a) * sp, 6 + Math.random() * 3, Math.sin(a) * sp), null, { scale: 0.6 }));
      }
    }
  }

  explode(p, radius, dmg, owner, opts = {}) {
    const T = this.terrain;
    const ground = T.heightAt(p.x, p.z);
    this.fx.explosion(p, radius, T.colors.dirt);
    this.world.flash.position.set(p.x, p.y + 1.5, p.z);
    this.world.flash.intensity = 30 + radius * 12;
    const d = this.cam.cam.position.distanceTo(p);
    this.cam.shake(clamp(radius * 0.22 * (1 - d / 90), 0, 1.2));
    this.sfx('explosion', radius / 5, clamp(1 - d / 160, 0.15, 1));
    if (!opts.noCrater && p.y - ground < radius * 0.6) {
      T.deform(p.x, p.z, radius * 0.72, radius * 0.3 * (opts.craterMul || 1));
      this.world.settleProps(p.x, p.z, radius);
    }
    this.world.destroyInRadius(p.x, p.y, p.z, radius * 0.75, this.fx);
    this.life.onExplosion(p, radius);
    // Wer im Verschlag steht, wird ned so leicht rausgschleudert (Schutz gilt für diesen Knall noch)
    const sheltered = new Set(this.units.filter((u) => u.alive && this.forts.shedFor(u)));
    this.forts.onExplosion(p, radius, dmg, owner);
    for (const u of this.units) {
      if (!u.alive) continue;
      if (u.scripted && u.scripted.tunnel && u.scripted.phase === 'travel') continue;
      const c = u.getCenter();
      const dist = c.distanceTo(p);
      if (dist < radius) {
        const f = 1 - dist / radius;
        const amount = dmg * Math.pow(f, 0.65) * (sheltered.has(u) ? 0.4 : 1);
        const dir = c.clone().sub(p);
        dir.y = Math.max(dir.y, 0) + 0.9;
        dir.normalize();
        const k = (opts.knock !== undefined ? opts.knock : dmg * 0.2) * (0.35 + 0.65 * f) * (sheltered.has(u) ? 0.3 : 1);
        u.impulse(dir.multiplyScalar(k));
        u.lastHitBy = owner;
        u.lastHitTime = this.time;
        this.damageUnit(u, amount, owner, null, 'explosion', true);
      }
    }
    for (const m of this.mines) {
      if (!m.dead && m.trig < 0 && m.pos.distanceTo(p) < radius) m.trig = 0.15 + Math.random() * 0.25;
    }
    for (const c of this.crates) {
      if (!c.dead && c.landed && c.pos.distanceTo(p) < radius) this.destroyCrate(c);
    }
    this.lastEvent = { pos: p.clone(), t: this.time };
  }

  damageUnit(u, amount, src, knock, kind, shelterDone = false) {
    if (!u.alive) return;
    // Deckung: Eingraben halbiert Explosionen, der Verschlag schluckt Feuer (Explosionen rechnet explode() selbst)
    if (kind === 'explosion' || kind === 'fire') {
      if (u.dug) amount *= kind === 'fire' ? 0.6 : 0.5;
      if (kind === 'fire' && !shelterDone && this.forts.shedFor(u)) amount *= 0.5;
    }
    amount = Math.round(amount);
    if (amount <= 0) return;
    u.hp -= amount;
    u.stats.dmgTaken += amount;
    u.squash = 1;
    this.hud.floatText(u.getHead().clone(), `-${amount}`, kind === 'gas' ? '#c6e05a' : '#ff5a4a');
    if (kind !== 'gas' && kind !== 'fall') this.fx.milk(u.getCenter());
    this.sfx('hit');
    const sh = this.shot;
    if (src && src.team !== u.team) {
      src.stats.dmg += amount;
      if (sh && src === this.unit) sh.enemyDmg += amount;
    } else if (src && src === u && sh) sh.selfDmg += amount;
    if (src) u.lastHitBy = src;
    if (u.hp <= 0) {
      this.kill(u, src, kind);
    } else if (u.hp > 0) {
      if (src === u) this.say(u, 'selfHit', 0.8);
      else if (src && src.team === u.team) this.say(u, 'friendly', 0.8);
      else this.say(u, 'hit', 0.45);
    }
    this.hud.updateTeams(this);
  }

  kill(u, src, kind) {
    if (!u.alive) return;
    u.hp = 0;
    u.alive = false;
    u.aiming = false;
    u.moving = false;
    u.deathKind = kind;
    u.deathT = 0;
    u.dug = false;
    u.digDepth = 0;
    if (u.scripted && u.scripted.tunnel) { u.scripted = null; u.tunnelDepth = 0; u.model.root.visible = true; }
    u.model.weapon.visible = false;
    u.model.chute.visible = false;
    u.scripted = null;
    if (src && src.team !== u.team) {
      src.stats.kills++;
      if (this.shot && src === this.unit) this.shot.kills++;
      if (src.alive) this.after(0.9, () => this.say(src, 'kill', 0.7));
    } else if (src === u && !this.demo) {
      this.hud.announce(pick(ANNOUNCE.selfKill), u.name, 1.4);
    }
    this.say(u, kind === 'drown' ? 'drown' : 'death');
    this.vocal(u, kind === 'drown' ? 'drown' : 'death');
    this.hud.updateTeams(this);
    this.hud.unitDied(u);
    if (u === this.unit && ['move', 'aim', 'target', 'retreat'].includes(this.phase)) {
      this.phase = 'resolve';
      this.resolveT = 0;
      this.shot = this.shot || { weapon: null, enemyDmg: 0, kills: 0, selfDmg: 0, offensive: false };
      this.hud.phase(this);
    }
  }

  onDrown(u) {
    if (!u.alive) return;
    this.fx.splash(new V3(u.pos.x, this.terrain.waterLevel, u.pos.z), 1.4);
    this.sfx('splash');
    const src = u.lastHitBy && this.time - u.lastHitTime < 12 ? u.lastHitBy : null;
    if (!this.demo) this.hud.announce(pick(ANNOUNCE.drown), u.name, 1.3);
    this.kill(u, src, 'drown');
    u.vel.set(0, 0, 0);
  }

  // --- Kisten ---------------------------------------------------------------
  spawnCrate() {
    let s = null;
    for (let i = 0; i < 10 && !s; i++) {
      const c = this.world.findSpot(this.rng, { maxSlope: 0.5, minDist: 1, minH: 1, area: 0.75 });
      if (c && !this.units.some((u) => u.alive && dist2D(u.pos.x, u.pos.z, c.x, c.z) < 3)) s = c;
    }
    if (!s) return;
    const r = this.rng.next();
    const type = r < 0.42 ? 'jause' : r < 0.9 ? 'waffen' : 'falle';
    const group = new THREE.Group();
    const box = new THREE.Mesh(itemGeometry(type === 'jause' ? 'crateHealth' : 'crate'), materials().item);
    box.castShadow = true;
    const chute = new THREE.Mesh(itemGeometry('chute'), materials().item);
    group.add(box, chute);
    const pos = new V3(s.x, s.y + 24, s.z);
    group.position.copy(pos);
    this.scene.add(group);
    this.crates.push({ pos, group, chute, type, landed: false, dead: false, sway: Math.random() * 6 });
    if (!this.demo && this.team && this.team.human) this.hud.toast('A Packerl fällt vom Himmel!');
  }

  destroyCrate(c) {
    if (c.dead) return;
    c.dead = true;
    this.scene.remove(c.group);
    this.fx.spawnDebris(c.pos.x, c.pos.y, c.pos.z, new THREE.Color('#7a5a3a'), 6, 4);
    if (c.type === 'falle') this.after(0.05, () => this.explode(c.pos.clone().setY(c.pos.y + 0.3), 3.6, 35, null));
  }

  pickupCrate(u, c) {
    c.dead = true;
    this.scene.remove(c.group);
    if (c.type === 'falle') {
      if (!this.demo) this.hud.announce('Überraschung!', 'Da Bauer hat a Falle gstellt.', 1.4);
      this.explode(c.pos.clone().setY(c.pos.y + 0.3), 3.6, 35, null);
      return;
    }
    this.sfx('pickup');
    if (c.type === 'jause') {
      this.heal(u, 30);
      this.say(u, 'jauseCrate', 0.9);
      return;
    }
    let id = this.rng.pick(CRATE_WEAPONS)[0];
    if (id === 'heiligekuh' && this.rng.next() < 0.6) id = 'granate';
    const cnt = CRATE_WEAPONS.find((x) => x[0] === id)[1];
    if (u.ammo[id] !== -1) u.ammo[id] = Math.max(0, u.ammo[id] || 0) + cnt;
    this.hud.floatText(u.getHead().clone(), `+${cnt} ${WEAPONS[id].name}`, '#ffd54f');
    this.say(u, 'crate', 0.8);
  }

  // --- Update ---------------------------------------------------------------
  update(dt) {
    if (this.disposed) return;
    if (this.paused) {
      this.cam.update(dt);
      return;
    }
    if (this.frameWaiters.length) {
      const w = this.frameWaiters;
      this.frameWaiters = [];
      w.forEach((r) => r(dt));
    }
    this.time += dt;
    const list = this.timers;
    this.timers = [];
    const due = [];
    for (const t of list) {
      t.t -= dt;
      if (t.t <= 0) due.push(t); else this.timers.push(t);
    }
    due.forEach((t) => t.fn());

    this.env.waterLevel = this.terrain.waterLevel;
    this.envCalm.waterLevel = this.terrain.waterLevel;
    this.world.update(dt);
    this.life.update(dt);
    this.forts.update(dt);
    if (this.waterAnim) {
      const a = this.waterAnim;
      a.t += dt / 1.6;
      const k = Math.min(1, a.t);
      this.world.setWaterLevel(a.from + (a.to - a.from) * k);
      if (k >= 1) {
        this.waterAnim = null;
        this.terrain.refreshColors();
      }
    }
    this.updateControl(dt);
    for (const u of this.units) u.update(dt);
    for (const p of this.projectiles) p.update(dt, this.env);
    if (this.projectiles.some((p) => p.dead)) {
      this.projectiles = this.projectiles.filter((p) => {
        if (p.dead) p.remove();
        return !p.dead;
      });
    }
    this.updateItems(dt);
    this.fx.update(dt);
    this.updatePhase(dt);
    this.updateCamera(dt);
    {
      const c = this.cam;
      const sniper = c.mode === 'aim' && c.opts && c.opts.sniper;
      const focus = (c.mode === 'aim' || c.mode === 'tactical') && this.unit ? this._occF || (this._occF = new V3()) : c.target;
      if (focus !== c.target) focus.set(this.unit.pos.x, this.unit.pos.y + 1.2, this.unit.pos.z);
      this.world.updateOcclusion(c.cam.position, focus, dt, !sniper && c.mode !== 'overview');
    }
    this.updateTactical(dt);
    this.updateMarkers(dt);
    if (this.app.input.locked && !this.wantsLock()) this.app.input.exitLock();
    this.hud.frame(this, dt);
  }

  updateControl(dt) {
    const u = this.unit;
    if (!u || !u.alive) return;
    if (!this.team || !this.team.human) return;
    u.moving = false;
    if (!['move', 'aim', 'target', 'retreat'].includes(this.phase)) return;
    const inp = this.app.input.axis();
    if ((this.phase === 'move' || this.phase === 'retreat') && !this.overview) {
      if (inp.x) u.yaw -= inp.x * 2.6 * dt;
      if (inp.y) this.walk(u, inp.y, dt);
    } else if (this.phase === 'aim' && !this.tac) {
      const W = WEAPONS[this.weapon];
      const fine = (inp.fine ? 0.25 : 1) * (this.cam.fov / 55);
      // quadratische Kennlinie: kleine Ausschläge = feines Zielen
      if (inp.x) u.yaw -= inp.x * Math.abs(inp.x) * 1.1 * dt * fine;
      if (inp.y) u.aimPitch = clamp(u.aimPitch + inp.y * Math.abs(inp.y) * 0.7 * dt * fine, this.pitchMin(W), this.pitchMax(W));
      if (this.charging) this.power = Math.min(1, this.power + dt / 2.2);
    }
    if (this.phase !== 'retreat') {
      this.turnTimer -= dt;
      if (this.turnTimer <= this.timerWarn && this.turnTimer > 0) {
        this.timerWarn--;
        this.sfx('beep');
      }
      if (this.turnTimer <= 0) {
        this.turnTimer = 0;
        if (this.charging) this.fire();
        else {
          this.say(u, 'timeout');
          this.endTurn();
        }
      }
    }
  }

  blocked(u, cat) {
    if (this.time - this.saidBlock > 3.5) {
      this.saidBlock = this.time;
      this.say(u, cat, 0.9);
    }
  }

  walk(u, f, dt) {
    if (!u.onGround || u.scripted) return false;
    if (u.stamina <= 0) {
      if (!this.tiredSaid) { this.tiredSaid = true; this.say(u, 'tired'); }
      return false;
    }
    if (u.dug) {
      // wer weggeht, steigt aus'm Loch
      this.forts.undig(u);
      this.sfx('dig');
    }
    const sp = WALK_SPEED * (f < 0 ? 0.55 : 1) * Math.abs(f);
    const dir = f < 0 ? -1 : 1;
    const dx = Math.sin(u.yaw) * sp * dt * dir, dz = Math.cos(u.yaw) * sp * dt * dir;
    const nx = u.pos.x + dx, nz = u.pos.z + dz;
    const nh = this.terrain.heightAt(nx, nz);
    const len = Math.hypot(dx, dz);
    if (nh < this.terrain.waterLevel + 0.1) { this.blocked(u, 'shore'); return false; }
    if ((nh - u.pos.y) / Math.max(len, 1e-4) > 1.3) { this.blocked(u, 'steep'); return false; }
    const ox = u.pos.x, oz = u.pos.z;
    u.pos.x = nx; u.pos.z = nz;
    this.world.collideCircle(u.pos, 0.45);
    for (const o of this.units) {
      if (o === u || !o.alive) continue;
      const ddx = u.pos.x - o.pos.x, ddz = u.pos.z - o.pos.z;
      const d = Math.hypot(ddx, ddz);
      if (d < 0.9 && d > 1e-4 && Math.abs(u.pos.y - o.pos.y) < 1.5) {
        u.pos.x = o.pos.x + (ddx / d) * 0.9;
        u.pos.z = o.pos.z + (ddz / d) * 0.9;
      }
    }
    if (this.terrain.heightAt(u.pos.x, u.pos.z) < this.terrain.waterLevel + 0.1) {
      u.pos.x = ox; u.pos.z = oz;
      return false;
    }
    const moved = Math.hypot(u.pos.x - ox, u.pos.z - oz);
    u.stamina = Math.max(0, u.stamina - moved * STAMINA_PER_M);
    this.moved += moved;
    if (this.moved > 0.4) this.canSwitch = false;
    u.moving = moved > 0.0005;
    return u.moving;
  }

  updateItems(dt) {
    const wl = this.terrain.waterLevel;
    // Minen
    for (const m of this.mines) {
      if (m.dead) continue;
      m.pos.y = this.terrain.heightAt(m.pos.x, m.pos.z);
      m.mesh.position.copy(m.pos);
      if (m.pos.y < wl - 0.1) {
        m.dead = true;
        this.scene.remove(m.mesh);
        continue;
      }
      if (m.trig < 0 && m.armed) {
        for (const u of this.units) {
          if (u.alive && dist2D(u.pos.x, u.pos.z, m.pos.x, m.pos.z) < 1.1 && Math.abs(u.pos.y - m.pos.y) < 1.3) {
            m.trig = 1.0;
            this.hud.floatText(m.pos.clone().setY(m.pos.y + 0.6), 'Pieps!', '#ffffff');
            break;
          }
        }
      }
      if (m.trig > 0) {
        m.trig -= dt;
        m.mesh.visible = Math.floor(m.trig * 10) % 2 === 0;
        if (Math.floor(m.trig * 10) % 3 === 0) this.sfx('beep');
        if (m.trig <= 0) {
          m.dead = true;
          this.scene.remove(m.mesh);
          this.explode(m.pos.clone().setY(m.pos.y + 0.25), m.W.radius, m.W.dmg, m.owner);
        }
      }
    }
    if (this.mines.some((m) => m.dead)) this.mines = this.mines.filter((m) => !m.dead);
    // Sprengladungen
    for (const t of this.tnts) {
      t.t -= dt;
      t.pos.y = this.terrain.heightAt(t.pos.x, t.pos.z);
      t.mesh.position.copy(t.pos);
      if (Math.random() < 0.6) this.fx.sparkle(new V3(t.pos.x, t.pos.y + 0.45, t.pos.z));
      if (t.t <= 0) {
        t.dead = true;
        this.scene.remove(t.mesh);
        this.explode(t.pos.clone().setY(t.pos.y + 0.3), t.W.radius, t.W.dmg, t.owner);
      }
    }
    if (this.tnts.some((t) => t.dead)) this.tnts = this.tnts.filter((t) => !t.dead);
    // Kisten
    for (const c of this.crates) {
      if (c.dead) continue;
      const g = this.terrain.heightAt(c.pos.x, c.pos.z);
      if (!c.landed) {
        c.pos.y -= 3.6 * dt;
        c.sway += dt;
        c.group.rotation.z = Math.sin(c.sway * 1.5) * 0.12;
        if (c.pos.y <= g) {
          c.pos.y = g;
          c.landed = true;
          c.chute.visible = false;
          c.group.rotation.z = 0;
          this.fx.impactDust(c.pos);
        }
      } else {
        c.pos.y = g;
        if (g < wl - 0.2) { c.dead = true; this.scene.remove(c.group); continue; }
        for (const u of this.units) {
          if (u.alive && dist2D(u.pos.x, u.pos.z, c.pos.x, c.pos.z) < 1.25 && Math.abs(u.pos.y - c.pos.y) < 1.6) {
            this.pickupCrate(u, c);
            break;
          }
        }
      }
      c.group.position.copy(c.pos);
    }
    if (this.crates.some((c) => c.dead)) this.crates = this.crates.filter((c) => !c.dead);
    // Gülle
    for (const g of this.gases) {
      g.emit -= dt;
      if (g.emit <= 0) {
        g.emit = this.app.quality === 'low' ? 0.12 : 0.05;
        this.fx.gas(g.pos, g.radius);
      }
    }
    // Flugzeuge
    for (const pl of this.planes) {
      pl.t += dt;
      const dist = pl.t * pl.speed;
      pl.mesh.position.copy(pl.start).addScaledVector(pl.fwd, dist);
      for (const b of pl.bombs) {
        if (!b.done && dist >= b.at) {
          b.done = true;
          const bW = { impact: true, radius: pl.W.radius, dmg: pl.W.dmg, wind: 0.1, mesh: 'bomb' };
          const v = pl.fwd.clone().multiplyScalar(9);
          v.y = -5;
          this.projectiles.push(new Projectile(this, bW, 'bomb', pl.mesh.position.clone().setY(pl.mesh.position.y - 1), v, pl.owner, { mesh: 'bomb', align: true }));
        }
      }
      if (pl.dud && !pl.dudSaid && dist > 130) {
        pl.dudSaid = true;
        if (!this.demo) this.hud.announce('Nix is!', line('dud'), 2);
      }
      if (pl.t >= pl.dur) {
        pl.done = true;
        this.scene.remove(pl.mesh);
      }
    }
    if (this.planes.some((p) => p.done)) this.planes = this.planes.filter((p) => !p.done);
    this.updateSwarms(dt);
    this.updateTractors(dt);
    for (const st of this.stuck) {
      st.t -= dt;
      if (st.t <= 0) { this.scene.remove(st.mesh); st.mesh.geometry.dispose(); st.done = true; }
    }
    if (this.stuck.some((x) => x.done)) this.stuck = this.stuck.filter((x) => !x.done);
  }

  isSettled() {
    if (this.projectiles.length || this.tnts.length || this.planes.length || this.swarms.length || this.tractors.length || this.busy > 0 || this.waterAnim) return false;
    if (this.mines.some((m) => m.trig > 0)) return false;
    for (const u of this.units) {
      if (u.alive) {
        if (!u.onGround || u.scripted || u.slide.lengthSq() > 0.05) return false;
      } else if (u.deathKind === 'drown') {
        if (u.deathT < 1.2) return false;
      } else if (u.deathT < 1.75) return false;
    }
    return true;
  }

  updatePhase(dt) {
    if (this.phase === 'resolve' || this.phase === 'retreat') {
      this.resolveT += dt;
      if (this.isSettled()) {
        this.settleT += dt;
        if (this.settleT > 0.6) this.afterResolve();
      } else this.settleT = 0;
      // Sicherheitsnetz: nach zu langer Wartezeit aufräumen und weitermachen
      if (this.resolveT > 18) {
        this.forceSettle();
        this.afterResolve();
      }
    } else if (this.settleCb) {
      this.settleWait = (this.settleWait || 0) + dt;
      const settled = this.isSettled();
      if (settled) this.settleT2 += dt; else this.settleT2 = 0;
      if (this.settleT2 > 0.5 || this.settleWait > 12) {
        if (!settled) this.forceSettle();
        const cb = this.settleCb;
        this.settleCb = null;
        this.settleWait = 0;
        cb();
      }
    }
  }

  // Alles, was noch fliegt, fährt oder summt, ohne Folgen beenden
  forceSettle() {
    this.addLog('  Sicherheitsnetz: aufgeräumt');
    for (const p of this.projectiles) p.remove();
    this.projectiles = [];
    for (const t of this.tnts) this.scene.remove(t.mesh);
    this.tnts = [];
    for (const tr of this.tractors) this.scene.remove(tr.mesh);
    this.tractors = [];
    this.swarms = [];
    for (const pl of this.planes) this.scene.remove(pl.mesh);
    this.planes = [];
    for (const m of this.mines) if (m.trig > 0) { m.trig = -1; m.mesh.visible = true; }
    this.busy = 0;
    if (this.waterAnim) {
      this.world.setWaterLevel(this.waterAnim.to);
      this.waterAnim = null;
      this.terrain.refreshColors();
    }
    for (const u of this.units) {
      if (u.alive) {
        u.scripted = null;
        u.slide.set(0, 0, 0);
        u.vel.set(0, 0, 0);
        u.onGround = true;
        u.pos.y = this.terrain.heightAt(u.pos.x, u.pos.z);
        u.model.chute.visible = false;
      } else {
        u.deathT = Math.max(u.deathT, 3);
      }
    }
  }

  afterResolve() {
    if (this.phase !== 'resolve' && this.phase !== 'retreat') return;
    const u = this.unit;
    const sh = this.shot || {};
    const W = WEAPONS[sh.weapon];
    if (u) u.aiming = false;
    this.addLog(`  done dmg=${sh.enemyDmg || 0} kills=${sh.kills || 0} self=${sh.selfDmg || 0}`);
    if (!this.demo) {
      if (sh.kills >= 3) this.hud.announce(pick(ANNOUNCE.multiKill), `${sh.kills} auf an Streich!`, 1.8);
      else if (sh.kills === 2) this.hud.announce(pick(ANNOUNCE.doubleKill), '', 1.6);
      else if (sh.enemyDmg >= 70) this.hud.announce(pick(ANNOUNCE.bigDamage), `${sh.enemyDmg} Schaden`, 1.3);
    }
    if (sh.offensive && sh.enemyDmg === 0 && u && u.alive && !sh.selfDmg) this.say(u, sh.blunder ? 'blunder' : 'miss', sh.blunder ? 0.95 : 0.55);
    if (this.checkVictory()) return;
    if (this.team && !this.team.human) {
      this.phase = 'ai';
      const r = this._resolveWaiter;
      this._resolveWaiter = null;
      if (r) r();
      return;
    }
    if (W && W.endsTurn === false && u && u.alive) {
      this.phase = 'move';
      u.setHeld(this.weapon = u.defaultWeapon());
      this.hud.phase(this);
      return;
    }
    this.endTurn();
  }

  // Kamera abhängig vom Geschehen
  wantCam(mode, obj, opts) {
    const c = this.cam;
    if (c.mode !== mode || c.obj !== obj || JSON.stringify(c.opts || {}) !== JSON.stringify(opts || {})) c.setMode(mode, obj, opts);
  }

  updateCamera(dt) {
    const c = this.cam;
    const u = this.unit;
    const ph = this.phase;
    // Zielfernrohr: eigenes Viech ausblenden, damit nix die Sicht verdeckt
    const Wc = this.weapon ? WEAPONS[this.weapon] : null;
    const scoped = !!(u && u.alive && u.aiming && ph === 'aim' && Wc && Wc.zoom && this.team && this.team.human && !this.overview);
    if (scoped !== this.scoped || (this.scopedUnit && this.scopedUnit !== u)) {
      if (this.scopedUnit && this.scopedUnit.alive) this.scopedUnit.model.root.visible = true;
      this.scoped = scoped;
      this.scopedUnit = scoped ? u : null;
      if (scoped) u.model.root.visible = false;
    }
    if (ph === 'gameover' || ph === 'intro') {
      // Orbit bleibt
    } else if (this.overview || ph === 'target') {
      if (c.mode !== 'overview') {
        c.setMode('overview', null, { keepTarget: true });
        if (u) c.goal.copy(u.pos);
      }
    } else if (this.tac && u && u.alive && ph === 'aim') {
      c.tc = this.tac;
      this.wantCam('tactical', u);
    } else if (u && u.alive && u.aiming && (ph === 'aim' || ph === 'ai')) {
      const W = WEAPONS[this.weapon];
      this.wantCam('aim', u, { ballistic: W.type === 'ballistic' || W.type === 'drive', sniper: !!W.zoom && ph === 'aim' });
    } else if (ph === 'resolve' || ph === 'turnEnd' || ph === 'retreat') {
      const p = this.projectiles[0];
      const flyer = this.units.find((x) => x.alive && (!x.onGround || x.scripted) && x !== u);
      if (p) this.wantCam('track', p);
      else if (this.tractors[0]) this.wantCam('track', this.tractors[0]);
      else if (this.swarms[0]) this.wantCam('track', this.swarms[0]);
      else if (this.planes[0]) this.wantCam('track', { pos: this.planes[0].mesh.position });
      else if (this.lastEvent && this.time - this.lastEvent.t < 1.6) this.wantCam('point', this.lastEvent.pos, { dist: 17 });
      else if (flyer) this.wantCam('track', flyer);
      else if (u && (u.alive || u.deathT < 2)) this.wantCam(ph === 'retreat' ? 'follow' : 'follow', u);
    } else if (u) {
      this.wantCam('follow', u);
    }
    c.update(dt);
  }

  updateMarkers(dt) {
    const u = this.unit;
    const ph = this.phase;
    const active = u && u.alive && ['move', 'aim', 'target', 'ai', 'retreat'].includes(ph);
    this.arrow.visible = !!active && ph !== 'aim' && !u.aiming && !this.demo;
    if (this.arrow.visible) {
      this.arrow.position.set(u.pos.x, u.pos.y + 3.05 + Math.sin(this.time * 4) * 0.1, u.pos.z);
      this.arrow.rotation.y += dt * 2.5;
    }
    // Zielhilfe: Flugbahn, Einschlagskreis, Fadenkreuz
    let shown = 0;
    let ringOn = false;
    const W = this.weapon ? WEAPONS[this.weapon] : null;
    const help = this.settings.aimHelp || 'full';
    this.aimInfo = null;
    const humanAim = !!(active && ph === 'aim' && W && this.team.human);
    if (this.powerHint && (!humanAim || Math.abs(u.yaw - this.powerHint.yaw) > 0.015 || Math.abs(u.aimPitch - this.powerHint.pitch) > 0.015)) this.powerHint = null;
    if (humanAim && W.type === 'ballistic') {
      const pw = this.charging ? Math.max(0.04, this.power) : this.presetPower();
      const vel = u.aimDir().multiplyScalar(W.speed * pw);
      const path = [];
      const full = help === 'full';
      const env = full ? this.env : this.envCalm;
      env.owner = u;
      const r = simulate(W, u.muzzle(), vel, env, full ? 8 : 0.55, help === 'off' ? null : path);
      env.owner = null;
      if (help !== 'off') {
        const n = Math.min(150, path.length / 3);
        for (let i = 0; i < n * 3; i++) this.previewArr[i] = path[i];
        shown = n;
        this.previewGeo.attributes.position.needsUpdate = true;
      }
      if (full && r.type !== 'timeout' && r.type !== 'gone') {
        const water = r.type === 'water';
        const p = new V3(r.x, water ? this.terrain.waterLevel : r.y, r.z);
        u.aimLandDist = dist2D(u.pos.x, u.pos.z, p.x, p.z);
        let enemy = null, friend = null, best = Infinity;
        const rr = W.swarm ? W.swarm.range : W.radius;
        for (const t of this.units) {
          if (!t.alive) continue;
          const d = t.getCenter().distanceTo(p);
          if (d < rr * 0.85) {
            if (t.team !== u.team) { if (d < best) { best = d; enemy = t; } } else if (!W.swarm) friend = t;
          }
        }
        ringOn = true;
        this.impactRing.position.set(p.x, p.y + 0.15, p.z);
        this.impactRing.scale.setScalar(rr * (1 + Math.sin(this.time * 8) * 0.04));
        this.impactRing.material.color.set(enemy ? '#ff2a2a' : friend ? '#ffd54f' : water ? '#8fd3ff' : '#ffffff');
        this.aimInfo = { point: p, enemy, friend, water, dist: u.aimLandDist, ballistic: true, swarm: !!W.swarm };
      } else if (!full) {
        u.aimLandDist = clamp(W.speed * pw * 1.1, 6, 40);
      }
    }
    if (humanAim && W.type === 'drive') {
      const path = [];
      const d = this.simulateDrive(u.pos, u.yaw, u, path);
      const n = Math.min(150, path.length / 3);
      for (let i = 0; i < n * 3; i++) this.previewArr[i] = path[i];
      shown = n;
      this.previewGeo.attributes.position.needsUpdate = true;
      const water = d.type === 'water';
      const p = new V3(d.x, water ? this.terrain.waterLevel : d.y, d.z);
      const c = new V3(d.x, d.y + 0.8, d.z);
      u.aimLandDist = dist2D(u.pos.x, u.pos.z, p.x, p.z);
      let enemy = null, friend = null;
      if (!water) {
        for (const t of this.units) {
          if (!t.alive || t === u) continue;
          if (t.getCenter().distanceTo(c) < W.radius * 0.85) { if (t.team !== u.team) enemy = enemy || t; else friend = t; }
        }
      }
      if (help !== 'off') {
        ringOn = true;
        this.impactRing.position.set(p.x, p.y + 0.15, p.z);
        this.impactRing.scale.setScalar(W.radius * (1 + Math.sin(this.time * 8) * 0.04));
        this.impactRing.material.color.set(enemy ? '#ff2a2a' : friend ? '#ffd54f' : water ? '#8fd3ff' : '#ffffff');
      }
      this.aimInfo = { point: p, enemy, friend, water, dist: u.aimLandDist, ballistic: true };
    }
    this.impactRing.visible = ringOn;
    this.previewGeo.setDrawRange(0, shown);
    this.preview.visible = shown > 0;
    // Laser und Fadenkreuz für direkte Waffen
    const direct = humanAim && (W.type === 'hitscan' || W.type === 'cone');
    this.laser.visible = !!direct && !W.pellets;
    if (direct) {
      const o = u.muzzle();
      const d = u.aimDir();
      const hit = this.traceRay(o, d, W.range, u);
      const pos = this.laserGeo.attributes.position;
      pos.setXYZ(0, o.x, o.y, o.z);
      pos.setXYZ(1, hit.point.x, hit.point.y, hit.point.z);
      pos.needsUpdate = true;
      const enemy = hit.unit && hit.unit.team !== u.team ? hit.unit : null;
      const friend = hit.unit && hit.unit.team === u.team ? hit.unit : null;
      this.laser.material.color.set(enemy ? '#ff2a2a' : friend ? '#ffd54f' : '#ffffff');
      this.aimInfo = { point: hit.point, enemy, friend, head: !!hit.head, dist: hit.dist, range: !hit.unit && !hit.terrain && !hit.prop, blocked: !hit.unit && (hit.terrain || hit.prop) && hit.dist < 25 };
    } else if (humanAim && W.type === 'melee') {
      const f = u.forward();
      let enemy = null;
      for (const t of this.units) {
        if (!t.alive || t.team === u.team) continue;
        const dx = t.pos.x - u.pos.x, dz = t.pos.z - u.pos.z;
        const dd = Math.hypot(dx, dz);
        if (dd <= W.range && (dx * f.x + dz * f.z) / (dd || 1) > Math.cos(60 * DEG) && Math.abs(t.pos.y - u.pos.y) < 1.6) enemy = t;
      }
      const p = enemy ? enemy.getHead().clone() : new V3(u.pos.x + f.x * 2, u.pos.y + 1.2, u.pos.z + f.z * 2);
      this.aimInfo = { point: p, enemy, melee: true };
    }
    // Zielmarker
    this.marker.visible = !!(active && ph === 'target' && this.targetPoint);
    if (this.marker.visible) {
      this.marker.position.copy(this.targetPoint).setY(this.targetPoint.y + 0.2);
      const r = W && W.type === 'strike' ? (W.scatter || 6) + 1 : 1.2;
      this.marker.scale.setScalar(r * (1 + Math.sin(this.time * 6) * 0.06));
      this.marker.rotation.y += dt;
    }
    this.rangeRing.visible = !!(active && ph === 'target' && W && W.type === 'jump');
    if (this.rangeRing.visible) {
      this.rangeRing.position.set(u.pos.x, u.pos.y + 0.3, u.pos.z);
      this.rangeRing.scale.setScalar(W.range);
    }
  }

  // --- Hilfen für KI und HUD ------------------------------------------------
  enemiesOf(team) { return this.units.filter((u) => u.alive && u.team !== team); }

  dispose() {
    this.disposed = true;
    this.timers = [];
    this.frameWaiters = [];
    for (const u of this.units) u.dispose();
    for (const p of this.projectiles) p.remove();
    for (const t of this.tractors) t.mesh.geometry.dispose();
    for (const st of this.stuck) st.mesh.geometry.dispose();
    this.world.dispose();
    this.scene.clear();
  }
}
