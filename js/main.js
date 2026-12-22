import * as THREE from 'three';
import { buildWorld, hallLights, LAYOUT, HALL_PROBE, softShadow } from './world.js';
import { Human } from './human.js';
import { Forklift, FORK_TIP } from './forklift.js';
import { UI, LINES, CHOICES, OUTCOMES } from './i18n.js';
import { CHOICE_ICON } from './icons.js';
import {
  $, V, renderer, scene, rig, audio, S, runId, simT, later, waitReal, wait, until, tween, guard, detach, ease, shortAngle,
  look, player, tmp, tmp2, yawTo, lookAtFn, lookDir, lookFrame, snapLook, playerWalk, playerStop, pathRemaining,
  flinch, shake, playerHead, playerChest, say, playerSays, stopVoice, hideSub, setPhase, goChoice, start,
} from './sim.js';

// Scenario "Bijna geraakt": de hal, de heftruck en Marco. Het gedeelde raamwerk
// (camera, ondertitels, keuze, nabespreking, VR) staat in js/sim.js.

// ------------------------------------------------------------------
// Licht
// ------------------------------------------------------------------
hallLights(scene);

// ------------------------------------------------------------------
// Plattegrond
// ------------------------------------------------------------------
// Belangrijke plekken (zie world.js voor de plattegrond).
const P = {
  start: V(-6.1, 1.8),
  walk1: V(-6.05, -3.0),
  gap: V(-4.75, -4.3),
  stop: V(-0.75, -7.85),
  flStart: V(14.8, -8.0),
  flLane: -8.0,
  exitSide: V(2.3, -6.85),
  stand: V(0.45, -7.4),
  standClose: V(-0.05, -7.55),
  sandraStart: V(-3.0, -19.2),
  sandraStop: V(-0.9, -6.6),
};
P.flStop = V(P.stop.x + 0.85 + FORK_TIP, P.flLane);
const WALKWAY = LAYOUT.walkwayPoint.clone();
const OFFICE = LAYOUT.office.clone();

// ------------------------------------------------------------------
// Wereld en personages
let fl;
let bgTruck;
let marco;
let sandra;
let npc;
let parked;

let worldGroup = null;
let npc2;
let npc3;
const blobs = [];

async function makeCast() {
  worldGroup = buildWorld(scene, renderer);

  fl = new Forklift({ number: '07' });
  scene.add(fl.root);

  bgTruck = new Forklift({ number: '03' });
  scene.add(bgTruck.root);
  const load = new THREE.Mesh(new THREE.BoxGeometry(0.78, 1.0, 1.1), new THREE.MeshStandardMaterial({ color: 0xc99a63, roughness: 0.9 }));
  load.position.set(0, 0.95, 0.75);
  load.castShadow = true;
  bgTruck.mast.add(load);
  bgTruck.mast.position.y += 0.4;

  parked = new Forklift({ number: '11', spot: false, beacon: false, color: 0xd99a00 });
  parked.root.position.set(9.0, 0, -18.3);
  parked.root.rotation.y = Math.PI * 0.62;
  parked.on = false;
  scene.add(parked.root);

  // Realistische personages (Microsoft Rocketbox, MIT-licentie).
  [marco, sandra, npc] = await Promise.all([
    Human.load({ model: 'models/marco.fbx', code: 'm108', anims: 'models/anim_m' }),
    Human.load({ model: 'models/sandra.fbx', code: 'f101', anims: 'models/anim_f' }),
    Human.load({ model: 'models/collega.fbx', code: 'm107', anims: 'models/anim_m', texMax: 1024 }), // alleen in de verte
  ]);
  scene.add(marco.root, sandra.root, npc.root);

  // Meer leven in de hal: een orderpicker bij de stelling en een collega bij de docks.
  [npc2, npc3] = await Promise.all([
    Human.load({ model: 'models/collega2.fbx', code: 'm102', anims: 'models/anim_m' }),
    Human.load({ model: 'models/collega3.fbx', code: 'm105', anims: 'models/anim_m', texMax: 1024 }),
  ]);
  npc2.root.position.set(-6.75, 0, -12.2);
  npc2.root.rotation.y = -Math.PI / 2;
  npc2.playForced('lookAround', 0.8, true);
  npc3.root.position.set(-5.6, 0, -19.4);
  npc3.root.rotation.y = Math.PI * 0.85;
  npc3.playForced('talkNeutral', 1, true);
  scene.add(npc2.root, npc3.root);

  // Zachte contactschaduwen onder personen en heftrucks.
  for (const p of [marco, sandra, npc, npc2, npc3]) {
    const b = softShadow(0.95, 0.95, 0.5, true);
    scene.add(b);
    blobs.push({ p, b });
  }
  for (const t of [fl, bgTruck, parked]) {
    const b = softShadow(1.7, 2.9, 0.55, false);
    b.position.set(0, 0.006, -0.05);
    b.rotation.x = -Math.PI / 2;
    t.root.add(b);
  }
  npc.root.position.set(-9, 0, -20.9);
  npcLoop();

  bgTruck.root.position.set(11.8, 0, 7);
  bgTruck.root.rotation.y = Math.PI;
  bgLoop();
}

async function npcLoop() {
  // Collega in de verte die heen en weer loopt langs de docks.
  for (;;) {
    await npc.walkTo([[6.5, -20.9]], 1.15);
    npc.faceTowards(6.5, -24);
    await waitReal(3.5);
    await npc.walkTo([[-9, -20.9]], 1.15);
    npc.faceTowards(-9, -24);
    await waitReal(4.5);
  }
}

async function bgLoop() {
  // Tweede heftruck in de gang achter de stellingen.
  for (;;) {
    await bgTruck.driveTo(11.8, -2, { maxSpeed: 2.2, accel: 0.9, decel: 1.2 });
    await waitReal(2.5);
    await bgTruck.driveTo(11.8, 7, { maxSpeed: 1.4, accel: 0.7, decel: 1.0 });
    await waitReal(3.0);
  }
}

function seatMarco() {
  fl.seatAnchor.add(marco.root);
  marco.cancelWalk();
  marco.root.position.set(0, 0, 0);
  marco.root.rotation.set(0, 0, 0);
  marco.seat = 1;
  // Aan het stuur: geen eigen handelingen (kin in de hand, nek wrijven …).
  marco.fidgetOK = false;
  marco.setHands('wheel');
  marco.setAim('l', null);
  marco.setAim('r', null);
  marco.lookTarget = null;
  marco.faceYaw = null;
}

function resetScene(state) {
  stopVoice();
  hideSub();
  playerStop();
  marco.cancelWalk();
  sandra.cancelWalk();
  fl.cancelDrive();
  fl.setSpeedInstant(0);
  look.uYaw = 0;
  look.uPitch = 0;
  S.outcome = null;
  sandra.root.visible = false;
  sandra.root.position.copy(P.sandraStart);
  sandra.setAim('r', null);
  sandra.setHands('clipboard');
  sandra.angerTarget = 0.15;
  sandra.lookTarget = null;
  fl.on = true;
  [marco, sandra].forEach((p) => {
    p.resetLife();
    p.clearForced();
    p.lockYaw = false;
    p.talk = null;
    p.stopSpeaking();
    p.pant = 0;
  });
  fl.root.rotation.y = -Math.PI / 2;
  if (state === 'start') {
    rig.position.copy(P.start);
    fl.root.position.copy(P.flStart);
    seatMarco();
    marco.anger = marco.angerTarget = 0.05;
    lookDir(yawTo(P.start, P.walk1), -0.08);
    snapLook();
  } else if (state === 'choice' || state === 'choice2') {
    showHud(false);
    rig.position.copy(P.stop);
    fl.root.position.copy(P.flStop);
    if (marco.root.parent !== scene) scene.add(marco.root);
    marco.root.position.copy(P.stand);
    marco.root.rotation.set(0, Math.atan2(P.stop.x - P.stand.x, P.stop.z - P.stand.z), 0);
    marco.seat = 0;
    marco.anger = marco.angerTarget = 0.9;
    marco.setHands('angry');
    marco.setAim('l', null);
    marco.setAim('r', null);
    marco.lookTarget = playerHead;
    // Tweede keuze: Marco heeft je sorry net weggewuifd (x1) en wacht met de armen over elkaar.
    if (state === 'choice2') {
      marco.anger = marco.angerTarget = 0.8;
      marco.setHands('crossed');
      marco.pant = 0.5;
    }
    lookAtFn(marcoHead, 5);
    snapLook();
  }
}

const marcoHead = (v) => marco.headWorld(v);
const sandraHead = (v) => sandra.headWorld(v);

// ------------------------------------------------------------------
// Spreken
// ------------------------------------------------------------------
// Emotie per regel: stuurt mond, kaak en gezicht tijdens het praten.
const LINE_EMO = {
  m1: { shout: 1 },
  m2: { shout: 0.55 },
  m3: { shout: 0.15, worry: 0.5 },
  // avert: hoe vaak/sterk de spreker wegkijkt (excuus: omlaag), zie Human.speak.
  a1: { worry: 0.3, avert: 0.7 },
  a2: { smile: 0.2, avert: 0.3 },
  b1: { sarcasm: 1, shout: 0.3 },
  b2: { shout: 0.35 },
  c1: { shout: 1 },
  c2: { shout: 0.45 },
  s1: { shout: 0.45 },
  // Volhouden: Marco valt meteen in na je sorry (x1), stug en afkoelend (h1), geërgerd (x2).
  x1: { shout: 0.7, pre: 0.08 },
  h1: { sarcasm: 0.25, avert: 0.5, pre: 0.1, tail: 0.3 },
  x2: { shout: 0.4, pre: 0.12 },
};

// Doel voor een prikgebaar naar de speler. Dichtbij (< 1,4 m) eindigt de hand op borsthoogte
// (25 cm lager), anders schuift de handschoen voor Marco's mond en valt de lipsync weg.
function jabChest() {
  const v = playerChest(new THREE.Vector3());
  const d = Math.hypot(v.x - marco.root.position.x, v.z - marco.root.position.z);
  if (d < 1.4) v.y -= 0.25;
  return v;
}

// Punt vlak voor iemand op heuphoogte: doel voor een hakgebaar.
function chopPoint(p) {
  const f = new THREE.Vector3(Math.sin(p.root.rotation.y), 0, Math.cos(p.root.rotation.y));
  return p.root.position.clone().addScaledVector(f, 0.7).setY(0.75);
}

// ------------------------------------------------------------------
// Heftruck in- en uitstappen
// ------------------------------------------------------------------
// Punt in het assenstelsel van de heftruck (x = linkerzijde, z = vooruit) naar de wereld.
function flLocal(x, y, z) {
  fl.root.updateMatrixWorld(true);
  return fl.root.localToWorld(new THREE.Vector3(x, y, z));
}

// Realistisch uitstappen: motor uit, zijwaarts draaien, opstaan met de hand aan de stijl
// van de kooi, via de treeplank naar beneden (driepuntscontact).
async function exitForklift(id) {
  const m = marco;
  m.lockYaw = true;
  // 1. Contactsleutel om: hand naar het dashboard, motor en zwaailamp uit.
  m.jab('r', flLocal(0.22, 1.05, 0.38), 0.7);
  await wait(0.45);
  guard(id);
  fl.on = false;
  if (audio.ready) audio.clank(fl.panner, 0, 900);
  await wait(0.35);
  guard(id);

  // Overstappen van stoel-houding (met offset) naar wortel op "stoelvloer"-hoogte.
  const seatFloor = flLocal(0, 0.4, -0.33);
  scene.attach(m.root);
  m.root.position.copy(seatFloor);
  m.root.rotation.set(0, fl.root.rotation.y, 0);
  m.seat = 0;
  m.playForced('sit', 1, true);

  // 2. Zijwaarts draaien op de stoel, richting de treeplank.
  const yawSeat = fl.root.rotation.y;
  const yawOut = yawSeat + Math.PI / 2;
  const swivelTo = flLocal(0.16, 0.4, -0.3);
  await tween(0.75, (k) => {
    const e = ease(k);
    m.root.rotation.y = yawSeat + (yawOut - yawSeat) * e;
    m.root.position.lerpVectors(seatFloor, swivelTo, e);
  });
  guard(id);

  // 3. Opstaan (motion capture) met de rechterhand aan de voorste stijl.
  m.exitStage = 3;
  const post = flLocal(0.5, 1.55, 0.5);
  m.setAim('r', post);
  const step = flLocal(0.62, 0.345, 0.18);
  const upDur = m.playForced('standUp', 1.25);
  await tween(upDur * 0.92, (k) => {
    const e = ease(Math.min(1, k * 1.15));
    m.root.position.lerpVectors(swivelTo, step, e);
  });
  guard(id);

  // 4. Van de treeplank naar de grond.
  m.exitStage = 4;
  const ground = flLocal(1.15, 0, 0.1);
  m.playForced('walk', 0.7, true);
  await tween(0.75, (k) => {
    const e = ease(k);
    m.root.position.lerpVectors(step, ground, e);
    m.root.position.y = step.y * (1 - e) + Math.sin(e * Math.PI) * 0.05;
    if (k > 0.55) m.setAim('r', null);
  });
  guard(id);
  m.setAim('r', null);
  m.clearForced();
  m.lockYaw = false;
  m.fidgetOK = true;
}

// Instappen in omgekeerde volgorde: opstappen met de hand aan de stijl, draaien, gaan zitten, motor aan.
async function enterForklift(id) {
  const m = marco;
  m.lookTarget = null;
  m.lockYaw = true;
  const ground = flLocal(1.15, 0, 0.1);
  const step = flLocal(0.62, 0.345, 0.18);
  const seatFloor = flLocal(0, 0.4, -0.33);
  // Naar de treeplank toe draaien.
  const yawIn = fl.root.rotation.y - Math.PI / 2;
  const yaw0 = m.root.rotation.y;
  const from = m.root.position.clone();
  await tween(0.45, (k) => {
    const e = ease(k);
    m.root.rotation.y = yaw0 + shortAngle(yawIn - yaw0) * e;
    m.root.position.lerpVectors(from, ground, e);
  });
  guard(id);
  // Opstappen met de linkerhand aan de voorste stijl.
  m.setAim('l', flLocal(0.5, 1.55, 0.5));
  m.playForced('walk', 0.7, true);
  await tween(0.7, (k) => {
    const e = ease(k);
    m.root.position.lerpVectors(ground, step, e);
    m.root.position.y = step.y * e + Math.sin(e * Math.PI) * 0.08;
  });
  guard(id);
  // Omdraaien en gaan zitten (motion capture).
  const sitDur = m.playForced('sitDown', 1.3);
  const yawSeat = fl.root.rotation.y;
  await tween(sitDur * 0.9, (k) => {
    const e = ease(Math.min(1, k * 1.25));
    m.root.rotation.y = yawIn + shortAngle(yawSeat - yawIn) * e;
    m.root.position.lerpVectors(step, seatFloor, e);
    if (k > 0.35) m.setAim('l', null);
  });
  guard(id);
  m.clearForced();
  m.lockYaw = false;
  seatMarco();
  // Motor aan.
  m.jab('r', flLocal(0.22, 1.05, 0.38), 0.6);
  await wait(0.4);
  guard(id);
  fl.on = true;
}

// ------------------------------------------------------------------
// Het scenario
// ------------------------------------------------------------------
async function runIntro(id) {
  resetScene('start');
  setPhase('intro');
  showHud(true);
  if (audio.ready) audio.ambience();
  await wait(1.0);
  guard(id);

  playerWalk([P.walk1, P.gap, P.stop], 1.35);
  // Op weg naar de opening in het hek: blik naar beneden, op de scanner.
  until(() => rig.position.distanceTo(P.walk1) < 0.35).then(() => {
    if (id === runId) lookDir(yawTo(P.gap, P.stop), -0.5, 2.2);
  });

  // Heftruck start op het juiste moment uit de dwarsgang.
  const flSpeed = 4;
  const travel = P.flStart.x - (P.flStop.x + (flSpeed * flSpeed) / (2 * 3.6));
  await until(() => pathRemaining() <= (travel / flSpeed) * player.speed);
  guard(id);
  fl.setSpeedInstant(flSpeed);
  const drive = fl.driveTo(P.flStop.x, P.flLane, { maxSpeed: flSpeed, accel: 2, decel: 3.6 });

  await until(() => fl.speed < flSpeed - 0.05 || fl.root.position.x <= P.flStop.x + 2.3);
  guard(id);
  if (audio.ready) {
    audio.horn(fl.panner);
    audio.screech(fl.panner, 1.05);
  }
  playerStop();
  showHud(false);
  lookAtFn(marcoHead, 10);
  shake(0.05);
  // Marco schrikt eerst (ziet je pas laat), de speler deinst terug.
  marco.lookTarget = playerHead;
  marco.surprise = 1;
  flinch(V(-0.28, 0.12), 0.35);

  await drive;
  guard(id);
  shake(0.09);
  if (audio.ready) audio.heartbeat(5, 0.9, 0.8);
  marco.angerTarget = 0.95;
  marco.lookTarget = playerHead;
  marco.setHands('angry');
  await wait(0.7);
  guard(id);

  await say(id, 'm1', [
    [0.0, () => marco.setHands('shout')], // hand al bij het eerste "Hé!" van het stuur
    [0.6, () => marco.jab('r', jabChest(), 0.6)],
  ]);
  // Geen dode stilte: Marco hijgt na en begint al aan zijn volgende zin terwijl hij van de
  // treeplank stapt en naar je toe loopt (eerst was het hier 6,5 s stil).
  marco.pant = 1;
  marco.exitStage = 0;
  const exit = detach(exitForklift(id));
  await until(() => marco.exitStage >= 3 || id !== runId);
  guard(id);
  await wait(0.45); // halverwege het opstaan begint hij al te praten
  guard(id);
  lookAtFn(marcoHead, 4);
  let walk = null;
  exit.then(() => {
    if (id !== runId) return;
    walk = marco.walkTo([[P.stand.x, P.stand.z]], 1.6);
    walk.then(() => {
      if (id === runId) marco.faceTowards(P.stop.x, P.stop.z);
    });
  });
  await say(id, 'm2', [
    [1.0, () => marco.setHands('armsOut')],
    [2.15, () => {
      marco.setAim('l', WALKWAY);
      marco.lookTarget = WALKWAY;
      // Even meekijken naar het voetpad, maar Marco blijft ruim in beeld (hooguit 30° naast hem).
      lookAtFn((v) => glanceToward(v, marcoHead, WALKWAY, 0.52), 2.2);
    }],
    [3.4, () => (marco.lookTarget = playerHead)],
    [3.55, () => lookAtFn(marcoHead, 2.5)],
    [5.15, () => {
      marco.setAim('l', null);
      marco.setHands('shout');
    }],
    [6.35, () => marco.jab('r', chopPoint(marco), 0.5)],
  ]);
  await exit;
  guard(id);
  if (walk) await walk;
  guard(id);
  marco.faceTowards(P.stop.x, P.stop.z);
  marco.setHands('angry');
  await say(id, 'm3', [
    [0.1, () => marco.setHands('armsOut')],
    [2.45, () => marco.setHands('headHand')],
  ]);
  marco.setHands('angry');
  await wait(0.5);
  guard(id);
  goChoice();
}

// Een kijkpunt in de richting van `to`, maar hooguit maxRad (horizontaal) naast `from`.
const _gA = new THREE.Vector3();
const _gB = new THREE.Vector3();
function glanceToward(v, from, to, maxRad) {
  const c = playerHead(_gA);
  const f = from(_gB);
  const a = Math.atan2(f.x - c.x, f.z - c.z);
  const d = shortAngle(Math.atan2(to.x - c.x, to.z - c.z) - a);
  const yaw = a + Math.sign(d) * Math.min(Math.abs(d), maxRad);
  const r = Math.hypot(to.x - c.x, to.z - c.z);
  return v.set(c.x + Math.sin(yaw) * r, THREE.MathUtils.lerp(f.y, to.y, 0.6), c.z + Math.cos(yaw) * r);
}

function onChoice(stage) {
  marco.lookTarget = playerHead;
  marco.setHands(stage === 2 ? 'crossed' : 'angry');
  // Marco's gezicht in de vrije strook boven het keuzepaneel (zie lookFrame in sim.js).
  const hv = new THREE.Vector3();
  lookFrame(() => [marco.headWorld(hv)], 2);
}

async function runBranch(id, key) {
  lookAtFn(marcoHead, 4);
  marco.lookTarget = playerHead;
  if (key === 'A') return branchA(id);
  if (key === 'A2') return branchA2(id);
  if (key === 'B2') return branchB2(id);
  if (key === 'C2') return branchC2(id);
  if (key === 'B') return branchB(id);
  return branchC(id);
}

// Punt bij de vorken van de heftruck (waar Marco naar wijst: "onder mijn vork").
const forkPoint = () => fl.root.localToWorld(new THREE.Vector3(0, 0.7, FORK_TIP - 0.9));

// A: je zegt sorry, maar Marco is nog niet klaar. Hij wuift het weg (x1) → tweede keuze.
async function branchA(id) {
  // Tijdens je sorry: nog vol adrenaline. Klein hoofdschudden, bij "Sorry" ongelovige wenkbrauwen.
  later(id, 1.1, () => marco.shake(0.45));
  later(id, 2.6, () => {
    marco.surprise = 0.35;
    marco.angerTarget = 0.95;
  });
  await playerSays(id, 'A');
  marco.setHands('armsOut');
  await say(id, 'x1', [
    [0.55, () => marco.react('startle')], // "Sorry?"
    [2.4, () => {
      // "… als je straks onder mijn vork ligt": korte hakbeweging en blik naar de vorken. De camera
      // blijft op Marco (de vorken liggen vlak voor je voeten; omlaag kijken haalt hem uit beeld).
      // Alleen de hand en een korte blik omlaag: met de blik vol op de vorken (opzij, laag) draait
      // hij zijn hele lichaam weg van de speler.
      marco.jab('l', forkPoint(), 0.6, 0.35);
      marco.avert(0.5, 0.8);
    }],
    [3.25, () => marco.jab('r', jabChest(), 0.5)],
  ]);
  marco.pant = 0.6;
  marco.angerTarget = 0.8;
  // Armen over elkaar: hij wacht af wat je nu zegt.
  marco.setHands('crossed');
  await wait(0.9);
  guard(id);
  return 'choice2';
}

// A2: rustig blijven en het nog een keer zeggen. Marco is stug, koelt af, en bindt in.
async function branchA2(id) {
  // Bij "over het pad" kijkt hij even naar het voetpad, bij het einde zakken de schouders iets.
  later(id, 2.0, () => (marco.lookTarget = WALKWAY));
  later(id, 2.75, () => (marco.lookTarget = playerHead));
  later(id, 3.0, () => {
    marco.angerTarget = 0.6;
    marco.sigh(0.5);
  });
  await playerSays(id, 'A2');
  await say(id, 'h1', [
    [0.8, () => marco.avert(1.0, 0.25)], // "Hm.": even weg, nog niet overtuigd
    [1.65, () => (marco.lookTarget = playerHead)],
    [2.0, () => marco.nod(0.35)], // "Dat zeg je nu.": nauwelijks een knik
  ]);
  // Een echte stilte: hij zakt, de armen gaan los, hij ademt uit.
  marco.angerTarget = 0.45;
  marco.pant = 0;
  await wait(0.7);
  guard(id);
  marco.setHands('relaxed');
  marco.sigh(0.9);
  await wait(1.3);
  guard(id);
  await calmEnding(id);
}

// Het bestaande einde van A: Marco zegt ook sorry, legt het pad nog eens uit en rijdt rustig weg.
async function calmEnding(id) {
  marco.angerTarget = 0.4;
  await say(id, 'a1', [
    [0.0, () => marco.setHands('calm')],
    [2.15, () => marco.avert(1.1, 0.9)], // "Sorry dat ik zo schreeuwde": blik omlaag
    [2.1, () => {
      marco.setHands('relaxed');
      marco.angerTarget = 0.12;
    }],
  ]);
  await say(id, 'a2', [
    [0.0, () => marco.setHands('calm')],
    [0.9, () => marco.setAim('l', WALKWAY)],
    [1.85, () => {
      marco.setAim('l', null);
      marco.nod();
    }],
    [3.9, () => marco.setHands('hips')],
  ]);
  marco.angerTarget = 0;
  marco.nod();
  await wait(1.2);
  guard(id);
  marco.setHands('relaxed');
  marco.lookTarget = null;
  await marco.walkTo([[P.exitSide.x, P.exitSide.z]], 1.25);
  guard(id);
  await enterForklift(id);
  lookAtFn(() => fl.root.localToWorld(tmp.set(0, 1.6, 0)), 2);
  fl.driveTo(10.5, P.flLane, { maxSpeed: 1.2, accel: 0.6, decel: 1 });
  await wait(2.6);
  guard(id);
}

// B2: je geeft op ("Ja ja, ik zei toch sorry"). Marco hoort dat je het niet meent en rijdt geërgerd weg.
async function branchB2(id) {
  later(id, 0.55, () => {
    marco.surprise = 0.45; // "Ja ja?": wenkbrauwen omhoog
    marco.angerTarget = 0.95;
  });
  later(id, 1.5, () => marco.react('scoff'));
  await playerSays(id, 'B2');
  await say(id, 'x2', [
    [0.05, () => marco.setHands('armsOut')],
    [1.15, () => marco.jab('r', jabChest(), 0.55)], // "Dit is geen grap"
    [2.2, () => marco.setHands('angry')],
  ]);
  // Hij schudt zijn hoofd, draait zich om en loopt naar de heftruck.
  await wait(0.45);
  guard(id);
  marco.shake(0.8);
  await wait(0.8);
  guard(id);
  marco.lookTarget = null;
  marco.setHands('relaxed');
  later(id, 1.0, () => (marco.lookTarget = playerHead)); // nog één blik over zijn schouder
  later(id, 1.8, () => (marco.lookTarget = null));
  await marco.walkTo([[P.exitSide.x, P.exitSide.z]], 1.5);
  guard(id);
  await enterForklift(id);
  lookAtFn(() => fl.root.localToWorld(tmp.set(0, 1.6, 0)), 2);
  fl.driveTo(10.5, P.flLane, { maxSpeed: 2.4, accel: 1.6, decel: 1.6 });
  await wait(2.2);
  guard(id);
}

// C2: je wordt alsnog boos ("Wat wil je nou nog meer van me?"). Marco ontploft, Sandra komt.
async function branchC2(id) {
  later(id, 0.6, () => marco.react('startle'));
  await playerSays(id, 'C2');
  marco.angerTarget = 1;
  marco.setHands('shout');
  marco.walkTo([[P.standClose.x, P.standClose.z]], 1.0).then(() => marco.faceTowards(P.stop.x, P.stop.z));
  later(id, 0.45, () => flinch(V(-0.22, -0.12), 0.6, false));
  shake(0.04);
  await wait(0.35);
  guard(id);
  // Pas nu het luid wordt, hoort Sandra het en komt ze eraan (net als in C): zo zegt Marco niet
  // 'ik ga het melden bij Sandra' terwijl ze al aan komt lopen.
  sandra.root.visible = true;
  sandra.root.position.copy(P.sandraStart);
  sandra.lookTarget = marcoHead;
  const sw = sandra.walkTo([[-1.7, -12.0], [P.sandraStop.x, P.sandraStop.z]], 2.1);
  await sandraComes(id, sw, [[0.0, () => marco.jab('r', jabChest(), 0.6)]]);
}

async function branchB(id) {
  later(id, 1.3, () => marco.react('scoff'));
  await playerSays(id, 'B');
  marco.angerTarget = 0.85;
  await say(id, 'b1', [
    [0.0, () => marco.setHands('armsOut')],
    [1.9, () => marco.jab('r', jabChest(), 0.8)],
    [3.0, () => marco.setHands('angry')],
  ]);
  let walk = null;
  await say(id, 'b2', [
    [0.0, () => marco.setHands('armsOut')],
    [0.9, () => marco.shake()],
    [4.0, () => marco.jab('r', chopPoint(marco), 0.55)],
    [5.2, () => {
      marco.lookTarget = null;
      marco.setHands('relaxed');
      walk = marco.walkTo([[P.exitSide.x, P.exitSide.z]], 1.45);
    }],
  ]);
  if (walk) await walk;
  guard(id);
  await enterForklift(id);
  lookAtFn(() => fl.root.localToWorld(tmp.set(0, 1.6, 0)), 2);
  fl.driveTo(10.5, P.flLane, { maxSpeed: 2.2, accel: 1.4, decel: 1.6 });
  await wait(2.2);
  guard(id);
}

async function branchC(id) {
  later(id, 0.7, () => marco.react('startle'));
  await playerSays(id, 'C');
  marco.angerTarget = 1;
  marco.walkTo([[P.standClose.x, P.standClose.z]], 1.0).then(() => marco.faceTowards(P.stop.x, P.stop.z));
  later(id, 0.55, () => flinch(V(-0.22, -0.12), 0.6, false));
  shake(0.04);
  await say(id, 'c1', [
    [0.0, () => marco.setHands('shout')],
    [1.38, () => marco.jab('r', jabChest(), 0.6)],
    [2.85, () => marco.jab('r', jabChest(), 0.5)],
    [3.5, () => marco.setHands('armsOut')],
  ]);
  sandra.root.visible = true;
  sandra.root.position.copy(P.sandraStart);
  sandra.lookTarget = marcoHead;
  const sw = sandra.walkTo([[-1.7, -12.0], [P.sandraStop.x, P.sandraStop.z]], 2.1);
  await sandraComes(id, sw);
}

// Vervolg van C (en C2): Marco gaat Sandra erbij halen, zij komt en neemt jullie mee naar kantoor.
async function sandraComes(id, sw, c2cues = []) {
  await say(id, 'c2', [
    ...c2cues,
    [1.75, () => marco.setAim('r', OFFICE)],
    [2.6, () => {
      marco.setAim('r', null);
      marco.setHands('angry');
    }],
  ]);
  if (sw) await sw;
  guard(id);
  sandra.faceTowards((marco.root.position.x + P.stop.x) / 2, (marco.root.position.z + P.stop.z) / 2);
  marco.lookTarget = sandraHead;
  lookAtFn(sandraHead, 4);
  await say(id, 's1', [
    [0.0, () => sandra.setHands('calm')],
    [1.6, () => (sandra.lookTarget = playerHead)],
    // Geen praatloop met opgeheven hand (leest als 'hoi'): ze wijst naar het kantoor.
    [3.95, () => {
      sandra.setAim('r', OFFICE);
      sandra.lookTarget = marcoHead;
    }],
  ]);
  marco.angerTarget = 0.65;
  marco.setHands('crossed');
  marco.walkTo([[P.stand.x, P.stand.z]], 0.7);
  await wait(1.0);
  guard(id);
  sandra.setAim('r', null);
  sandra.setHands('clipboard');
  sandra.lookTarget = null;
  sandra.walkTo([[1.5, -11.5], [8.0, -15.6], [11.2, -16.4]], 1.4);
  await wait(0.7);
  guard(id);
  marco.lookTarget = null;
  marco.setHands('relaxed');
  // Een pas achter Sandra en iets opzij (niet schouder aan schouder: dat leest als hand in hand).
  marco.walkTo([[2.1, -10.6], [7.6, -15.0], [10.4, -15.9]], 1.12);
  lookAtFn(sandraHead, 2);
  // "Jullie allebei mee": Sandra kijkt even om naar de speler, en de speler loopt mee.
  later(id, 0.4, () => (sandra.lookTarget = playerHead));
  later(id, 1.7, () => (sandra.lookTarget = null));
  await wait(0.6);
  guard(id);
  playerWalk([V(-0.2, -9.5), V(1.5, -11.5)], 1.1);
  await wait(2.4);
  guard(id);
}

// Scanner-scherm tijdens de intro.
const hudEl = $('#hud');
let hudT0 = 0;
function showHud(on) {
  hudEl.hidden = !on;
  hudT0 = simT;
}
// De afteltijd loopt op de simulatietijd (staat stil als de oefening stilstaat) en begint op
// 01:30: echte haast.
function tickHud() {
  if (hudEl.hidden) return;
  const left = Math.max(0, 90 - (simT - hudT0));
  const m = Math.floor(left / 60);
  const s = Math.floor(left % 60);
  hudEl.querySelector('.hud-time').textContent = `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

// ------------------------------------------------------------------
// Geluid
// ------------------------------------------------------------------
function setupAudio() {
  marco.panner = audio.spatial({ ref: 1.4, rolloff: 1.2 });
  sandra.panner = audio.spatial({ ref: 1.4, rolloff: 1.2 });
  fl.panner = audio.spatial({ ref: 2.2, rolloff: 1.0 });
  fl.engineSnd = audio.engine(fl.panner);
  fl.beeperSnd = audio.beeper(fl.panner);
  bgTruck.panner = audio.spatial({ ref: 1.5, rolloff: 1.3 });
  bgTruck.engineSnd = audio.engine(bgTruck.panner);
  bgTruck.beeperSnd = audio.beeper(bgTruck.panner);
  marco.onStep = () => audio.step(0.3, marco.panner);
  marco.breathSnd = audio.breather(marco.panner);
  sandra.breathSnd = audio.breather(sandra.panner);
  sandra.onStep = () => audio.step(0.25, sandra.panner);
  distantPanner = audio.spatial({ ref: 3, rolloff: 1 });
}
let distantPanner = null;
let nextDistant = 6;

function updateAudio(dt, camPos) {
  for (const p of [marco, sandra]) {
    p.headWorld(tmp);
    audio.place(p.panner, tmp);
    // Hoe verder weg, hoe meer galm van de hal (direct geluid vs. reflecties).
    const dist = tmp.distanceTo(camPos);
    audio.setWet(p.panner, THREE.MathUtils.clamp(0.25 + dist * 0.09, 0.25, 0.95));
    // Hoorbaar ademen: inademen voor een zin, hijgen na het schreeuwen.
    p.breathSnd?.set(p.breath * 0.5 + p.pant * (0.55 + 0.45 * Math.sin(p.time * 7.5)), Math.sin(p.time * 7.5) > 0);
  }
  for (const t of [fl, bgTruck]) {
    audio.place(t.panner, t.root.localToWorld(tmp.set(0, 1.0, 0)));
    t.engineSnd.set(t.speed, t.on);
    if (t.speed < -0.05) t.beeperSnd.on();
    else t.beeperSnd.off();
  }
  nextDistant -= dt;
  if (nextDistant < 0 && S.phase !== 'loading') {
    nextDistant = 7 + Math.random() * 9;
    audio.place(distantPanner, tmp.set(-10 + Math.random() * 28, 3, -20 + Math.random() * 26));
    audio.distantEvent(distantPanner);
  }
}

// ------------------------------------------------------------------
// Per beeld
// ------------------------------------------------------------------
function update(dt, wdt) {
  if (S.phase === 'title') {
    look.fYaw = yawTo(P.start, P.walk1) - 0.35 + Math.sin(simT * 0.11) * 0.55;
    look.fPitch = -0.02;
  }
  fl.update(wdt);
  bgTruck.update(wdt);
  parked.update(wdt);
  marco.update(wdt);
  sandra.update(wdt);
  npc.update(wdt);
  npc2.update(wdt);
  npc3.update(wdt);
  worldGroup?.userData.update?.(dt, simT);
  for (const { p, b } of blobs) {
    const show = p.root.visible && p.root.parent === scene && p.seat < 0.5;
    b.visible = show;
    if (show) b.position.set(p.root.position.x, 0.006, p.root.position.z);
  }
  tickHud();
}

start({
  texts: { UI, LINES, CHOICES, OUTCOMES },
  choiceIcon: CHOICE_ICON,
  choiceOrder: { 1: ['B', 'A', 'C'], 2: ['A2', 'C2', 'B2'] },
  subColors: { marco: '#f2c500', sandra: '#ff8a3d', you: '#5fd48b' },
  lineEmo: LINE_EMO,
  lipsync: 'models/lipsync.json',
  audioDir: 'audio/',
  person: (who) => (who === 'sandra' ? sandra : marco),
  envProbe: HALL_PROBE,
  build: makeCast,
  reset: resetScene,
  intro: runIntro,
  onChoice,
  branch: runBranch,
  update,
  setupAudio,
  updateAudio,
  debug: { get fl() { return fl; }, get marco() { return marco; } },
});
