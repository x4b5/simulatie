"""Animaties opschonen en maken met Blender (bpy als Python-module, zonder venster).

    pip install bpy                                   # Blender 5.x, zie README
    python tools/blender/animaties.py                 # motion capture -> Blender -> models/anim_*.bin
    python tools/blender/animaties.py --blend a.blend # ook een .blend bewaren om in te bewerken
    python tools/blender/animaties.py --uit a.blend   # een zelf bewerkte .blend weer exporteren

Wat er per animatie gebeurt:
 1. lus:    het stuk zoeken waarvan begin en eind het best op elkaar lijken, en de laatste seconde
            laten overvloeien naar de aanloop van het begin (geen sprong bij het herhalen);
 2. voeten: de heupbeweging blijft in de animatie en elke voet die staat, staat ook echt stil
            (IK in Blender). Past de voet aan het eind van de lus niet op het begin, dan zet hij
            een klein pasje;
 3. nieuw:  bewegingen die niet in de motion capture zitten (zie NIEUW), met sleutels op de voeten
            en het bekken, opgelost met dezelfde IK.

De bron is de oorspronkelijke set uit Microsoft Rocketbox, zoals die in git staat (BRON).
Eenheden: centimeters, y omhoog, z vooruit (net als in js/human.js); 24 beelden per seconde.
"""

import argparse
import json
import math
import os
import subprocess
import sys

import bpy
import numpy as np
from mathutils import Matrix, Quaternion, Vector

HIER = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HIER))
BRON = 'de59090'  # commit met de onbewerkte animaties
FPS = 24
VLOEI = 24  # lengte van de overvloeiing aan het eind van een lus (beelden)
SETS = {'m': 'man', 'f': 'vrouw', 'k': 'man'}  # animatieset -> skelet
KANTEN = ('L', 'R')

# Lussen: kortste lengte (s) en hoeveel van de verplaatsing door stappen overblijft (1 = alles).
# Zonder die demping zet Marco in zijn boosheid stappen van 40 cm, tot in het gezicht van de speler.
LUS = {
    'm': {n: {} for n in ('sit', 'idleAngry', 'talkExcited', 'listenAngry', 'talkRelaxed', 'talkNeutral', 'presentLeft', 'presentRight')}
    | {'talkAngry': {'stap': 0.35}, 'talkAngry2': {'stap': 0.35}},
    'f': {n: {} for n in ('documents', 'talkFirm', 'talkAngry')},
    'k': {n: {} for n in ('sitTable', 'sitTable2', 'sitTableRelaxed', 'sitTableThink', 'sitTableNervous', 'listenSad', 'listenNervous')},
}
# Niet aankomen: hier hoort de verplaatsing bij de beweging, of het scenario verplaatst zelf.
LATEN = {'standUp', 'sitDown', 'sitDownChair'}
LOPEN = {'walk', 'walkFast'}


# ------------------------------------------------------------------
# Rekenen met rijen quaternions (x, y, z, w)
# ------------------------------------------------------------------
def qmul(a, b):
    ax, ay, az, aw = np.moveaxis(a, -1, 0)
    bx, by, bz, bw = np.moveaxis(b, -1, 0)
    return np.stack([aw * bx + ax * bw + ay * bz - az * by, aw * by - ax * bz + ay * bw + az * bx,
                     aw * bz + ax * by - ay * bx + az * bw, aw * bw - ax * bx - ay * by - az * bz], -1)


def qinv(q):
    return q * np.array([-1, -1, -1, 1.0])


def qrot(q, v):
    u, w = q[..., :3], q[..., 3:]
    t = 2 * np.cross(u, v)
    return v + w * t + np.cross(u, t)


def qas(as_, hoek):
    as_ = np.asarray(as_, float)
    h = np.asarray(hoek, float)[..., None] / 2
    return np.concatenate([np.sin(h) * as_, np.cos(h)], -1)


def slerp(a, b, t):
    t = np.asarray(t, float)[..., None]
    d = (a * b).sum(-1, keepdims=True)
    b = np.where(d < 0, -b, b)
    d = np.clip(abs(d), 0, 1)
    h = np.arccos(d)
    s = np.sin(h)
    dicht = s < 1e-4
    s = np.where(dicht, 1, s)
    r = np.where(dicht, a * (1 - t) + b * t, (np.sin((1 - t) * h) * a + np.sin(t * h) * b) / s)
    return r / np.linalg.norm(r, axis=-1, keepdims=True)


def zacht(x):
    x = np.clip(x, 0, 1)
    return x * x * x * (10 + x * (-15 + 6 * x))


# ------------------------------------------------------------------
# Skelet en animaties lezen / schrijven
# ------------------------------------------------------------------
class Skelet:
    def __init__(self, naam):
        with open(os.path.join(HIER, 'skelet.json')) as f:
            self.botten = json.load(f)[naam]
        self.naam = naam
        self.i = {b['n']: k for k, b in enumerate(self.botten)}

    def wereld(self, namen, Q, P):
        """Voorwaartse kinematica: stand en plaats van elk bot, per beeld."""
        F = len(Q)
        bi = {n: k for k, n in enumerate(namen)}
        W = {}
        for b in self.botten:
            q = Q[:, bi[b['n']]] if b['n'] in bi else np.tile(np.array(b['q'], float), (F, 1))
            t = P if b['n'] == 'Bip01' else np.tile(np.array(b['t'], float), (F, 1))
            if b['p'] is None:
                W[b['n']] = (q, t)
            else:
                pq, pt = W[b['p']]
                W[b['n']] = (qmul(pq, q), pt + qrot(pq, t))
        return W


def lees_bron(s):
    def git(ext):
        return subprocess.run(['git', '-C', REPO, 'show', f'{BRON}:models/anim_{s}.{ext}'], check=True, capture_output=True).stdout

    kop, bin_ = json.loads(git('json')), git('bin')
    nb = len(kop['bones'])
    q = np.frombuffer(bin_, np.int16, kop['qLen']).reshape(-1, nb, 4) / 32767.0
    p = np.frombuffer(bin_, np.float32, kop['pLen'], kop['pByteOffset'])
    sk = Skelet(SETS[s])
    clips = {}
    for c in kop['clips']:
        a, F = c['qOff'] // (4 * nb), c['frames']
        Q = q[a:a + F].copy()
        for k, n in enumerate(kop['bones']):
            if not c['has'][k]:
                Q[:, k] = sk.botten[sk.i[n]]['q'] if n in sk.i else (0, 0, 0, 1)
        Q /= np.linalg.norm(Q, axis=-1, keepdims=True)
        P = p[c['pOff']:c['pOff'] + F * 6].reshape(F, 2, 3)[:, 0].astype(float)
        clips[c['name']] = {'Q': Q, 'P': P, 'has': c['has'], 'extra': {'motion': 1} if c.get('motion') else {}}
    # Twee hulpbotten uit de opname bestaan niet in het skelet: weglaten.
    echt = [k for k, n in enumerate(kop['bones']) if n in sk.i]
    for c in clips.values():
        c['Q'], c['has'] = c['Q'][:, echt], [c['has'][k] for k in echt]
    return [kop['bones'][k] for k in echt], clips


def schrijf(s, namen, clips, stand):
    """Zelfde binaire vorm als voorheen: 16-bit draaiingen, daarna de plaats van wortel en bekken."""
    kop = {'fps': FPS, 'bones': namen, 'stand': stand, 'clips': []}
    qs, ps, qo, po = [], [], 0, 0
    for naam, c in clips.items():
        F = len(c['Q'])
        kop['clips'].append({'name': naam, 'duration': round((F - 1) / FPS, 4), 'frames': F, 'has': c['has'],
                             'posBones': ['Bip01'], 'qOff': qo, 'pOff': po, **c['extra']})
        qs.append(np.round(c['Q'] * 32767).astype('<i2').ravel())
        ps.append(c['P'].astype('<f4').ravel())
        qo += qs[-1].size
        po += ps[-1].size
    qb = np.concatenate(qs).tobytes()
    qb += b'\0' * (-len(qb) % 4)
    kop |= {'qLen': qo, 'pLen': po, 'pByteOffset': len(qb)}
    basis = os.path.join(REPO, 'models', f'anim_{s}')
    with open(basis + '.bin', 'wb') as f:
        f.write(qb + np.concatenate(ps).tobytes())
    with open(basis + '.json', 'w') as f:
        json.dump(kop, f, separators=(',', ':'))


# ------------------------------------------------------------------
# Blender: skelet, IK en Actions
# ------------------------------------------------------------------
class Rig:
    """Het skelet in Blender. Elk bot krijgt exact de assen van het spel, dus er is geen omrekening
    (en geen gokwerk) nodig. Alles hangt onder een leeg object dat y-omhoog naar z-omhoog draait."""

    def __init__(self, sk):
        self.sk = sk
        self.scene = bpy.context.scene
        self.scene.render.fps = FPS
        self.wortel = bpy.data.objects.new(f'{sk.naam}', None)
        self.wortel.rotation_euler = (math.pi / 2, 0, 0)
        self.wortel.scale = (0.01,) * 3
        self.scene.collection.objects.link(self.wortel)
        arm = bpy.data.armatures.new(f'skelet_{sk.naam}')
        self.ob = bpy.data.objects.new(f'skelet_{sk.naam}', arm)
        self.scene.collection.objects.link(self.ob)
        self.ob.parent = self.wortel
        bpy.context.view_layer.objects.active = self.ob
        bpy.ops.object.mode_set(mode='EDIT')
        self.rust = {}
        for b in sk.botten:
            m = Matrix.LocRotScale(Vector(b['t']), Quaternion((b['q'][3], *b['q'][:3])), None)
            if b['p'] is None:
                self.rust[b['n']] = m
                continue
            self.rust[b['n']] = self.rust[b['p']] @ m
            e = arm.edit_bones.new(b['n'])
            e.head, e.tail = (0, 0, 0), (0, 4, 0)
            e.matrix = self.rust[b['n']]
            if b['p'] in arm.edit_bones:
                e.parent = arm.edit_bones[b['p']]
        # Hulpbotten voor de benen: Blender rekent IK langs de y-as van een bot, deze bibliotheek
        # legt botten langs x. Dus een eigen keten heup-knie-enkel, waar de echte botten aan hangen.
        for k in KANTEN:
            heup, knie, enkel = (self.rust[f'Bip01_{k}_{d}'].translation for d in ('Thigh', 'Calf', 'Foot'))
            ouder = arm.edit_bones[self.heup_ouder(k)]
            for n, a, z, echt in ((f'ik_{k}_dij', heup, knie, 'Thigh'), (f'ik_{k}_kuit', knie, enkel, 'Calf')):
                e = arm.edit_bones.new(n)
                e.head, e.tail, e.parent = a, z, ouder
                m = arm.edit_bones.new(n + '_stand')
                m.head, m.tail = (0, 0, 0), (0, 4, 0)
                m.matrix, m.parent = self.rust[f'Bip01_{k}_{echt}'], e
                ouder = e
        bpy.ops.object.mode_set(mode='OBJECT')
        # Rust van elk bot t.o.v. zijn ouder, zoals Blender hem kent.
        self.lokaal = {}
        for b in arm.bones:
            r = b.parent.matrix_local.inverted() @ b.matrix_local if b.parent else b.matrix_local.copy()
            self.lokaal[b.name] = r
        for pb in self.ob.pose.bones:
            pb.rotation_mode = 'QUATERNION'
        # Voeten: een doel per enkel; de kuit krijgt IK over twee botten, de voet de stand van het doel.
        self.doel = {}
        self.knie = -1
        for k in KANTEN:
            e = bpy.data.objects.new(f'voet_{k}_{sk.naam}', None)
            e.empty_display_size = 10
            e.rotation_mode = 'QUATERNION'
            self.scene.collection.objects.link(e)
            e.parent = self.ob
            self.doel[k] = e
            pb = self.ob.pose.bones
            ik = pb[f'ik_{k}_kuit'].constraints.new('IK')
            ik.target, ik.chain_count, ik.iterations, ik.use_stretch = e, 2, 500, False
            for d, h in (('Thigh', 'dij'), ('Calf', 'kuit')):
                c = pb[f'Bip01_{k}_{d}'].constraints.new('COPY_ROTATION')
                c.target, c.subtarget = self.ob, f'ik_{k}_{h}_stand'
            cr = self.ob.pose.bones[f'Bip01_{k}_Foot'].constraints.new('COPY_ROTATION')
            cr.target = e

    def heup_ouder(self, k):
        # In deze bibliotheek hangen de bovenbenen aan de onderste wervel, niet aan het bekken.
        return self.sk.botten[self.sk.i[f'Bip01_{k}_Thigh']]['p']

    def zet_actie(self, ob, naam, paden):
        """paden: {data_path: array (beelden, onderdelen)} -> Action met een sleutel per beeld."""
        act = bpy.data.actions.new(naam)
        act.use_fake_user = True
        ob.animation_data_create()
        ob.animation_data.action = act
        for pad, waarden in paden.items():
            F = len(waarden)
            for i in range(waarden.shape[1]):
                fc = act.fcurve_ensure_for_datablock(ob, pad, index=i)
                fc.keyframe_points.add(F)
                co = np.empty(F * 2)
                co[0::2] = np.arange(F)
                co[1::2] = waarden[:, i]
                fc.keyframe_points.foreach_set('co', co)
                fc.keyframe_points.foreach_set('interpolation', np.full(F, 1, np.int32))  # lineair
                fc.update()
        return act

    def pose_paden(self, namen, Q, P):
        """Spelwaarden -> pose-kanalen: basis = rust^-1 * lokaal."""
        paden = {}
        for k, n in enumerate(namen):
            if n not in self.lokaal:
                continue
            _, r, _ = self.lokaal[n].decompose()
            r = np.array([r.x, r.y, r.z, r.w])
            b = qmul(qinv(r)[None], Q[:, k])
            teken = np.sign(np.einsum('ij,ij->i', b[1:], b[:-1]))
            b[1:] *= np.cumprod(np.where(teken == 0, 1, teken))[:, None]
            paden[f'pose.bones["{n}"].rotation_quaternion'] = b[:, [3, 0, 1, 2]]
            if n == 'Bip01':
                rt = np.array(self.lokaal[n].translation)
                paden[f'pose.bones["{n}"].location'] = qrot(qinv(r)[None], P - rt)
        return paden

    def bak(self, naam, namen, Q, P, enkel, stand):
        """Pose + voetdoelen -> Action met opgeloste benen. Geeft de nieuwe draaiingen terug.
        enkel[k]: plaats van de enkel, stand[k]: stand van de voet (beide in het skelet)."""
        F = len(Q)
        # Een knie die in de opname iets naar achteren doorzakt, eerst de goede kant op buigen: IK
        # begint bij deze pose en kiest anders soms de verkeerde kant.
        Q0, Q = Q, Q.copy()
        for k in KANTEN:
            i = namen.index(f'Bip01_{k}_Calf')
            buig = 2 * np.arctan2(Q[:, i, 2], Q[:, i, 3])  # de knie scharniert om z
            buig = (buig + np.pi) % (2 * np.pi) - np.pi
            r = np.sign(np.median(buig[np.abs(buig) > 0.15])) if (np.abs(buig) > 0.15).any() else self.knie
            self.knie = r
            tekort = np.maximum(0, math.radians(5) - buig * r)
            Q[:, i] = qmul(Q[:, i], qas((0, 0, 1), r * tekort))
        W = self.sk.wereld(namen, Q, P)
        paden = self.pose_paden(namen, Q, P)
        Q = Q0
        # De hulpketen begint in de pose van de motion capture: IK hoeft alleen het verschil te doen.
        for k in KANTEN:
            ouder = W[self.heup_ouder(k)][0]
            for d, h in (('Thigh', 'dij'), ('Calf', 'kuit')):
                n = f'ik_{k}_{h}'
                echt = np.array(self.rust[f'Bip01_{k}_{d}'].to_quaternion())[[1, 2, 3, 0]]
                hulp = np.array(self.ob.data.bones[n].matrix_local.to_quaternion())[[1, 2, 3, 0]]
                w = qmul(qmul(W[f'Bip01_{k}_{d}'][0], qinv(echt)[None]), hulp[None])
                r = np.array(self.lokaal[n].to_quaternion())[[1, 2, 3, 0]]
                b = qmul(qinv(r)[None], qmul(qinv(ouder), w))
                paden[f'pose.bones["{n}"].rotation_quaternion'] = b[:, [3, 0, 1, 2]]
                ouder = w
            self.zet_actie(self.doel[k], f'{naam}.voet_{k}', {'location': enkel[k], 'rotation_quaternion': stand[k][:, [3, 0, 1, 2]]})
        ruw = self.zet_actie(self.ob, f'{naam}.ruw', paden)
        self._dempers(False)
        uit = Q.copy()
        benen = [f'Bip01_{k}_{d}' for k in KANTEN for d in ('Thigh', 'Calf', 'Foot')]
        idx = [namen.index(n) for n in benen]
        pb = self.ob.pose.bones
        for f in range(F):
            self.scene.frame_set(f)
            ob = self.ob.evaluated_get(bpy.context.evaluated_depsgraph_get())
            for n, i in zip(benen, idx):
                p = ob.pose.bones[n]
                q = (p.parent.matrix.inverted() @ p.matrix).to_quaternion()
                uit[f, i] = (q.x, q.y, q.z, q.w)
        # De opgeloste versie als definitieve Action (zonder IK te bekijken en te bewerken).
        self._dempers(True)
        self.bewaar_actie(naam, namen, uit, P)
        bpy.data.actions.remove(ruw)
        for e in self.doel.values():
            bpy.data.actions.remove(e.animation_data.action)
        return uit

    def bewaar_actie(self, naam, namen, Q, P):
        self.zet_actie(self.ob, f'{self.sk.naam}.{naam}', self.pose_paden(namen, Q, P))

    def lees_actie(self, act, namen, oud):
        """Omgekeerde van pose_paden: een (bewerkte) Action terug naar spelwaarden."""
        a, b = (int(round(v)) for v in act.frame_range)
        kr = {(fc.data_path, fc.array_index): fc for fc in act.layers[0].strips[0].channelbags[0].fcurves}
        beelden = range(a, b + 1)
        lees = lambda pad, n: np.array([[kr[pad, i].evaluate(f) for i in range(n)] for f in beelden])
        Q, P = np.repeat(oud['Q'][:1], len(beelden), 0), None
        for k, n in enumerate(namen):
            if n not in self.lokaal:
                continue
            r = np.array(self.lokaal[n].to_quaternion())[[1, 2, 3, 0]]
            q = lees(f'pose.bones["{n}"].rotation_quaternion', 4)[:, [1, 2, 3, 0]]
            Q[:, k] = qmul(r[None], q / np.linalg.norm(q, axis=1, keepdims=True))
            if n == 'Bip01':
                P = qrot(r[None], lees(f'pose.bones["{n}"].location', 3)) + np.array(self.lokaal[n].translation)
        return {**oud, 'Q': Q, 'P': P}

    def _dempers(self, uit):
        for b in self.ob.pose.bones:
            for c in b.constraints:
                c.mute = uit


# ------------------------------------------------------------------
# Bewerkingen
# ------------------------------------------------------------------
VOLG = ['Bip01_Head', 'Bip01_Spine2', 'Bip01_Pelvis'] + [f'Bip01_{k}_{d}' for k in KANTEN for d in ('Hand', 'Forearm', 'Finger2', 'Foot', 'Toe0', 'Toe0')]


def zoek_lus(sk, namen, c, stap, min_deel=0.5):
    """Begin- en eindbeeld waarvan houding en snelheid het best op elkaar lijken; langer is beter."""
    W = sk.wereld(namen, c['Q'], c['P'])
    X = np.concatenate([W[n][1] for n in VOLG], 1)
    X = np.concatenate([X, np.gradient(X, axis=0) * 4], 1) / math.sqrt(len(VOLG))
    F = len(X)
    D = np.sqrt(((X[:, None] - X[None]) ** 2).sum(-1))
    kort = max(6 * FPS, int(F * min_deel))
    beste = min((D[i, j] - 0.012 * (j - i), i, j) for i in range(VLOEI, F - kort) for j in range(i + kort, F))
    return beste[1], beste[2], D[beste[1], beste[2]]


def staan(teen):
    """Per beeld: staat de voet stil? Geeft de gladde baan van de teen, met vaste punten waar hij staat."""
    F = len(teen)
    v = np.zeros(F)
    v[1:-1] = np.hypot(*(teen[2:] - teen[:-2])[:, [0, 2]].T) / 2 * FPS
    v[0], v[-1] = v[1], v[-2]
    stil = np.convolve(np.pad(v, 2, 'edge'), np.ones(5) / 5, 'valid') < 9
    vakken, f = [], 0
    while f < F:
        if stil[f]:
            e = f
            while e + 1 < F and stil[e + 1]:
                e += 1
            if e - f >= 4:
                vakken.append((f, e, np.median(teen[f:e + 1][:, [0, 2]], 0)))
            f = e + 1
        else:
            f += 1
    if not vakken:
        return teen[:, [0, 2]].copy(), []
    # Kleine verschuivingen (< 2,5 cm) zijn geen stap: dan blijft de voet gewoon staan.
    goed = [vakken[0]]
    for a, e, p in vakken[1:]:
        a0, _, p0 = goed[-1]
        if np.hypot(*(p - p0)) < 2.5:
            goed[-1] = (a0, e, p0)
        else:
            goed.append((a, e, p))
    baan = np.empty((F, 2))
    baan[:goed[0][0] + 1] = goed[0][2]
    baan[goed[-1][0]:] = goed[-1][2]
    for (a, e, p), (a2, _, p2) in zip(goed, goed[1:] + [(None, None, None)]):
        baan[a:e + 1] = p
        if a2 is None:
            break
        t = teen[e:a2 + 1][:, [0, 2]]
        u = np.clip(((t - t[0]) @ (t[-1] - t[0])) / max(1e-6, ((t[-1] - t[0]) ** 2).sum()), 0, 1)
        u = np.maximum.accumulate(u)
        baan[e:a2 + 1] = p + (p2 - p) * u[:, None]
    return baan, goed


def niet_overstrekken(sk, namen, Q, P, enkel, graden=5):
    """Een been dat net te kort komt, klapt recht en dat zie je als een knikje in de knie. Dan zakt
    het bekken een fractie, met een vloeiende aanloop."""
    W = sk.wereld(namen, Q, P)
    zak = np.zeros(len(P))
    for k in KANTEN:
        heup = W[f'Bip01_{k}_Thigh'][1]
        a, b = (np.linalg.norm(sk.botten[sk.i[f'Bip01_{k}_{d}']]['t']) for d in ('Calf', 'Foot'))
        r = math.sqrt(a * a + b * b + 2 * a * b * math.cos(math.radians(graden)))
        d = enkel[k] - heup
        plat = d[:, 0] ** 2 + d[:, 2] ** 2
        zak = np.maximum(zak, -d[:, 1] - np.sqrt(np.maximum(r * r - plat, 1)))
    n = min(9, len(P) // 6)
    # Grootste waarde in de buurt, daarna gladstrijken; rondom doorgeteld zodat een lus sluit.
    rond = len(P) - 1
    z = zak[:-1]
    z = np.max([np.roll(z, i) for i in range(-n, n + 1)], 0)
    kern = np.hanning(2 * n + 1) / np.hanning(2 * n + 1).sum()
    z = sum(w * np.roll(z, i) for i, w in zip(range(-n, n + 1), kern))
    P = P.copy()
    P[:, 1] -= z[np.arange(len(P)) % rond]
    return P


def verwerk(rig, namen, naam, c, basis, lus=None):
    """Lus dichtmaken en voeten vastzetten. basis[k]: waar de teen in rust staat (gedeeld door alle
    staande animaties, zodat de voeten ook bij het overvloeien tussen animaties blijven staan)."""
    sk, Q, P = rig.sk, c['Q'], c['P'].copy()
    zit = naam.startswith('sit')
    stap = (lus or {}).get('stap', 1)
    W = sk.wereld(namen, Q, P)
    baan = {}
    for k in KANTEN:
        baan[k], _ = staan(W[f'Bip01_{k}_Toe0'][1])
    if not zit:
        # Wie als geheel naast de gewone plek staat: terugschuiven (alleen documents).
        m = sum(baan[k][0] - basis[k] for k in KANTEN) / 2
        if np.hypot(*m) > 2.5:
            for k in KANTEN:
                baan[k] = baan[k] - m
            P[:, [0, 2]] -= m
    wens = {}
    for k in KANTEN:
        weg = baan[k] - basis[k] if not zit else np.zeros_like(baan[k])
        if not zit:
            d = np.hypot(*weg.T)[:, None]
            weg = weg * zacht((d - 2) / 3) * stap  # tot 2 cm: precies op de vaste plek
            wens[k] = basis[k] + weg
        else:
            wens[k] = baan[k].copy()
    if stap != 1:
        # Bekken evenveel minder laten meelopen als de voeten.
        P[:, [0, 2]] -= sum((baan[k] - wens[k]) for k in KANTEN) / 2
    teen_y = {k: W[f'Bip01_{k}_Toe0'][1][:, 1].copy() for k in KANTEN}
    if lus is not None:
        W2 = {'Q': Q, 'P': P}
        i, j, _ = zoek_lus(sk, namen, W2, stap)
        s = zacht(np.arange(VLOEI + 1) / VLOEI)
        a, b = slice(j - VLOEI, j + 1), slice(i - VLOEI, i + 1)
        Qe, Pe = slerp(Q[a], Q[b], s[:, None] * np.ones(Q.shape[1])), P[a] + (P[b] - P[a]) * s[:, None]
        Q, P = np.concatenate([Q[i:j - VLOEI], Qe]), np.concatenate([P[i:j - VLOEI], Pe])
        for n, k in enumerate(KANTEN):
            pa, pb = wens[k][a], wens[k][b]
            ver = np.hypot(*(pb[-1] - pa[0]))
            hef = np.zeros(VLOEI + 1)
            if ver > 1.5:
                # Pasje: eerst links, dan rechts.
                u = (np.arange(VLOEI + 1) / VLOEI - (0.06 if n == 0 else 0.5)) / 0.42
                g = zacht(u)
                hef = np.sin(np.pi * np.clip(u, 0, 1)) ** 2 * min(5, 1.5 + ver * 0.25)
            else:
                g = s
            wens[k] = np.concatenate([wens[k][i:j - VLOEI], pa + (pb - pa) * g[:, None]])
            y = teen_y[k]
            teen_y[k] = np.concatenate([y[i:j - VLOEI], y[a] + (y[b] - y[a]) * s + hef])
    W = sk.wereld(namen, Q, P)
    enkel, stand = {}, {}
    for k in KANTEN:
        teen, e = W[f'Bip01_{k}_Toe0'][1], W[f'Bip01_{k}_Foot']
        d = np.stack([wens[k][:, 0] - teen[:, 0], teen_y[k] - teen[:, 1], wens[k][:, 1] - teen[:, 2]], 1)
        enkel[k], stand[k] = e[1] + d, e[0]
    P = niet_overstrekken(sk, namen, Q, P, enkel)
    uit = rig.bak(naam, namen, Q, P, enkel, stand)
    return {**c, 'Q': uit, 'P': P, 'extra': {**c['extra'], 'wortel': 1}}


# ------------------------------------------------------------------
# Nieuwe bewegingen (niet in de motion capture)
# ------------------------------------------------------------------
def pas(Q, namen, bot, sk, W, draai):
    """Draait een bot in de ruimte van het lichaam (x links, y omhoog, z vooruit): rij van hoeken."""
    k = namen.index(bot)
    ouder = W[sk.botten[sk.i[bot]]['p']][0]
    Q[:, k] = qmul(qinv(ouder), qmul(draai, qmul(ouder, Q[:, k])))


def bocht(rig, namen, idle, basis, kant):
    """Op de plek draaien met echte pasjes: een kwartslag per cyclus van 1 s, twee stappen. In het
    spel draait het personage zelf; in de animatie draait een staande voet dus precies tegen."""
    sk, F, theta = rig.sk, FPS + 1, math.pi / 2
    u = np.arange(F) / (F - 1)
    r = 1 if kant == 'L' else -1  # + = naar links (rechtsom om y in deze assen)
    Q = np.repeat(idle['Q'][:1], F, 0)
    P = np.repeat(idle['P'][:1], F, 0)
    W0 = sk.wereld(namen, Q[:1], P[:1])
    zwaai = 0.42  # deel van de cyclus dat een voet los is
    enkel, stand = {}, {}
    druk = {}
    for k in KANTEN:
        binnen = k == kant  # de binnenste voet draait het eerst en het verst uit
        t = (u + (0.0 if binnen else 0.5)) % 1
        midden = math.radians(10 if binnen else -8)
        half = theta * (1 - zwaai) / 2
        los = np.clip(t / zwaai, 0, 1)
        a = np.where(t < zwaai, -half + 2 * half * zacht(los), half - theta * (t - zwaai))
        hoek = r * (a + midden)
        hef = np.where(t < zwaai, np.sin(np.pi * los) ** 2, 0) * 5
        druk[k] = np.where(t < zwaai, 0.0, 1.0)
        e, es = W0[f'Bip01_{k}_Foot'][1][0], W0[f'Bip01_{k}_Foot'][0][0]
        q = qas((0, 1, 0), hoek)
        enkel[k] = qrot(q, np.tile(e * np.array([1.0, 1, 1]), (F, 1))) + np.stack([0 * hef, hef, 0 * hef], 1)
        stand[k] = qmul(q, np.tile(es, (F, 1)))
        # Bovenbeen alvast meedraaien: dan ligt het knievlak goed voordat IK begint.
        pas(Q, namen, f'Bip01_{k}_Thigh', sk, sk.wereld(namen, Q, P), qas((0, 1, 0), hoek * 0.8))
        pas(Q, namen, f'Bip01_{k}_Thigh', sk, sk.wereld(namen, Q, P), qas(qrot(q, np.array([[1.0, 0, 0]])), -0.05 - hef * 0.03))
    # Gewicht naar het been dat staat, een fractie door de knieen, schouders iets vooruit in de draai.
    # Periodiek gladstrijken, zodat begin en eind precies op elkaar aansluiten.
    g = (druk['L'] - druk['R'])[:-1]
    kern = np.hanning(13) / np.hanning(13).sum()
    g = np.real(np.fft.ifft(np.fft.fft(g) * np.fft.fft(np.roll(np.pad(kern, (0, len(g) - 13)), -6))))
    g = np.append(g, g[0])
    P[:, 0] += 2.6 * g
    P[:, 1] += -1.0 + 0.5 * np.cos(4 * np.pi * u)
    for bot, roll, yaw in (('Bip01_Pelvis', 0.03, 0.06), ('Bip01_Spine1', -0.04, 0.05), ('Bip01_Spine2', -0.01, 0.05)):
        pas(Q, namen, bot, sk, sk.wereld(namen, Q, P), qmul(qas((0, 1, 0), np.full(F, r * yaw)), qas((0, 0, 1), -g * roll)))
    # Armen los langs het lichaam, een kleine zwaai tegen de benen in.
    for k, m in (('L', 1), ('R', -1)):
        pas(Q, namen, f'Bip01_{k}_UpperArm', sk, sk.wereld(namen, Q, P), qas((1, 0, 0), m * 0.07 * g))
    P = niet_overstrekken(sk, namen, Q, P, enkel, 10)
    uit = rig.bak(f'turn{kant}', namen, Q, P, enkel, stand)
    return {'Q': uit, 'P': P, 'has': idle['has'], 'extra': {'wortel': 1, 'draai': round(r * theta / ((F - 1) / FPS), 4)}}


def gewicht(rig, namen, idle, basis):
    """Lang staan: het gewicht gaat op ongelijke momenten van het ene naar het andere been. Het
    bekken schuift en kantelt, het vrije been ontspant (knie iets naar voren), de romp blijft recht."""
    sk = rig.sk
    n = 2 if len(idle['Q']) < 330 else 1
    Q = np.concatenate([idle['Q'][:-1]] * n + [idle['Q'][-1:]])
    P = np.concatenate([idle['P'][:-1]] * n + [idle['P'][-1:]])
    F = len(Q)
    # Sleutels: (deel van de lus, kant: + = links). Blender maakt er vloeiende krommen van.
    sleutels = [(0, 0.15), (0.07, 0.15), (0.13, 1), (0.36, 0.85), (0.42, -0.75), (0.63, -0.95), (0.70, 0.3), (0.80, 0.4), (0.87, -0.35), (0.94, -0.2), (1, 0.15)]
    act = bpy.data.actions.new('gewicht.kromme')
    hulp = bpy.data.objects.new('gewicht', None)
    hulp.animation_data_create()
    hulp.animation_data.action = act
    fc = act.fcurve_ensure_for_datablock(hulp, 'location', index=0)
    for t, v in sleutels:
        kp = fc.keyframe_points.insert(t * (F - 1), v)
        kp.interpolation = 'BEZIER'
        kp.handle_left_type = kp.handle_right_type = 'AUTO_CLAMPED'
    fc.update()
    g = np.array([fc.evaluate(f) for f in range(F)])
    bpy.data.objects.remove(hulp)
    bpy.data.actions.remove(act)
    W = sk.wereld(namen, Q, P)
    enkel = {k: np.repeat(W[f'Bip01_{k}_Foot'][1][:1], F, 0) for k in KANTEN}
    stand = {k: np.repeat(W[f'Bip01_{k}_Foot'][0][:1], F, 0) for k in KANTEN}
    P = P.copy()
    P[:, 0] += 4.2 * g
    P[:, 1] -= 1.0 * np.abs(g)
    for bot, roll, yaw in (('Bip01_Pelvis', 0.060, 0.05), ('Bip01_Spine1', -0.045, -0.03), ('Bip01_Spine2', -0.035, -0.02), ('Bip01_Neck', 0.012, 0)):
        pas(Q, namen, bot, sk, sk.wereld(namen, Q, P), qmul(qas((0, 1, 0), g * yaw), qas((0, 0, 1), g * roll)))
    # De voeten blijven staan; de knie van het vrije been zakt iets naar voren.
    P = niet_overstrekken(sk, namen, Q, P, enkel, 6)
    uit = rig.bak('idleShift', namen, Q, P, enkel, stand)
    return {'Q': uit, 'P': P, 'has': idle['has'], 'extra': {'wortel': 1}}


def van_stoel(rig, namen, op):
    """Opstaan van een kantinestoel. In de motion capture gaat het lichaam 42 cm naar voren, maar daar
    staat de tafel. Hier blijft het bekken achter en komen de voeten in twee pasjes onder het lichaam."""
    sk, Q = rig.sk, op['Q']
    F = len(Q)
    P0 = op['P']
    P = P0.copy()
    P[:, [0, 2]] = P0[:1, [0, 2]]
    W0 = sk.wereld(namen, Q, P0)
    weg = (P0 - P)[:, [0, 2]]
    u = np.arange(F) / (F - 1)
    enkel, stand = {}, {}
    for k, begin in (('R', 0.10), ('L', 0.36)):
        es, e = W0[f'Bip01_{k}_Foot']
        x = np.clip((u - begin) / 0.26, 0, 1)
        d = weg[-1][None] * zacht(x)[:, None]
        hef = np.sin(np.pi * x) ** 2 * 5
        enkel[k] = e + np.stack([-d[:, 0], hef, -d[:, 1]], 1)
        stand[k] = es
    uit = rig.bak('standUpChair', namen, Q, P, enkel, stand)
    return {'Q': uit, 'P': P, 'has': op['has'], 'extra': {'wortel': 1}}


# ------------------------------------------------------------------
# Alles bij elkaar
# ------------------------------------------------------------------
def natuurlijk_tempo(sk, namen, c):
    """Loopsnelheid (m/s) waarbij de voeten precies stilstaan: zo snel gaat de staande voet naar achteren."""
    d = c['P'][-1, 2] - c['P'][0, 2]
    return round(d * 0.01 / ((len(c['Q']) - 1) / FPS), 4)


def bouw(alleen=None):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    rigs, basis, uit, namen_, stand = {}, {}, {}, {}, {}
    for s in ('m', 'k', 'f'):
        namen, clips = lees_bron(s)
        namen_[s] = namen
        sk = SETS[s]
        if sk not in rigs:
            rigs[sk] = Rig(Skelet(sk))
            W = rigs[sk].sk.wereld(namen, clips['idle']['Q'], clips['idle']['P'])
            # Waar de enkels zijn als iemand gewoon staat (het spel zet de voeten daar neer na het lopen).
            stand[sk] = {k.lower(): [round(float(v), 4) for v in (*np.median(W[f'Bip01_{k}_Foot'][1], 0), *W[f'Bip01_{k}_Foot'][0][0])] for k in KANTEN}
            basis[sk] = {k: np.median(W[f'Bip01_{k}_Toe0'][1][:, [0, 2]], 0) for k in KANTEN}
        rig = rigs[sk]
        klaar = {}
        for naam, c in clips.items():
            if alleen and naam not in alleen:
                klaar[naam] = c
                continue
            if naam in LATEN:
                klaar[naam] = c
            elif naam in LOPEN:
                # Alleen de gemiddelde snelheid eruit: het deinen en versnellen per stap blijft.
                P = c['P'].copy()
                P[:, 2] -= P[0, 2] + (P[-1, 2] - P[0, 2]) * np.arange(len(P)) / (len(P) - 1)
                klaar[naam] = {**c, 'P': P, 'extra': {'wortel': 1, 'tempo': natuurlijk_tempo(rig.sk, namen, c)}}
            else:
                klaar[naam] = verwerk(rig, namen, naam, c, basis[sk], LUS[s].get(naam))
        if s in 'mf':
            idle = klaar['idle']
            klaar['idleShift'] = gewicht(rig, namen, idle, basis[sk])
            klaar['turnL'] = bocht(rig, namen, idle, basis[sk], 'L')
            klaar['turnR'] = bocht(rig, namen, idle, basis[sk], 'R')
            if s == 'm':
                man_op = clips['standUp']
        if s == 'k':
            klaar['standUpChair'] = van_stoel(rig, namen, man_op)
        uit[s] = klaar
    return rigs, namen_, uit, stand


def naar_blend(pad, rigs, namen, uit):
    """Alles in een .blend, met een personage aan elk skelet, om in Blender te bekijken en te bewerken."""
    for s, clips in uit.items():
        rig = rigs[SETS[s]]
        for naam, c in clips.items():
            if f'{rig.sk.naam}.{naam}' not in bpy.data.actions:
                rig.bewaar_actie(naam, namen[s], c['Q'], c['P'])
    for sk, model in (('man', 'marco'), ('vrouw', 'sandra')):
        rig = rigs[sk]
        voor = set(bpy.data.objects)
        bpy.ops.import_scene.fbx(filepath=os.path.join(REPO, 'models', f'{model}.fbx'), use_anim=False)
        nieuw = [o for o in bpy.data.objects if o not in voor]
        bpy.context.view_layer.update()
        for o in [o for o in nieuw if o.type == 'MESH']:
            w = o.matrix_world.copy()
            for g in o.vertex_groups:
                g.name = g.name.replace(' ', '_')
            for m in list(o.modifiers):
                o.modifiers.remove(m)
            o.modifiers.new('skelet', 'ARMATURE').object = rig.ob
            o.parent = rig.ob
            o.matrix_world = w
        for o in [o for o in nieuw if o.type != 'MESH']:
            bpy.data.objects.remove(o)
        rig.ob.animation_data.action = bpy.data.actions[f'{sk}.idle']
        rig.wortel.location.x = -0.6 if sk == 'man' else 0.6
    bpy.context.scene.frame_end = 240
    bpy.ops.wm.save_as_mainfile(filepath=os.path.abspath(pad), compress=True)


def neem_over(pad, rigs, namen, uit):
    with bpy.data.libraries.load(os.path.abspath(pad)) as (bron, doel):
        doel.actions = list(bron.actions)
    acties = {a.name.split('.0')[0]: a for a in doel.actions if a}
    for s, clips in uit.items():
        rig = rigs[SETS[s]]
        for naam, c in clips.items():
            act = acties.get(f'{rig.sk.naam}.{naam}')
            if act:
                clips[naam] = rig.lees_actie(act, namen[s], c)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--blend', help='bewaar ook een .blend met alle Actions')
    ap.add_argument('--uit', help='exporteer de Actions uit deze .blend naar models/')
    o = ap.parse_args()
    rigs, namen, uit, stand = bouw()
    if o.uit:
        neem_over(o.uit, rigs, namen, uit)
    for s in uit:
        schrijf(s, namen[s], uit[s], stand[SETS[s]])
    if o.blend:
        naar_blend(o.blend, rigs, namen, uit)


if __name__ == '__main__':
    main()
