"""Meet de gebakken animaties: naad van de lus, schuivende voeten, knieen. Zonder Blender te draaien:
    python tools/blender/controle.py            (alleen numpy nodig)
"""
import json
import os
import sys

import numpy as np

HIER = os.path.dirname(os.path.abspath(__file__))
MODELS = os.path.join(HIER, '..', '..', 'models')
EENMALIG = {'standUp', 'sitDown', 'sitDownChair', 'standUpChair', 'sitTableShrug', 'sitTableTouchFace', 'sitTableLook', 'nod', 'shake'}


def qmul(a, b):
    ax, ay, az, aw = np.moveaxis(a, -1, 0)
    bx, by, bz, bw = np.moveaxis(b, -1, 0)
    return np.stack([aw * bx + ax * bw + ay * bz - az * by, aw * by - ax * bz + ay * bw + az * bx,
                     aw * bz + ax * by - ay * bx + az * bw, aw * bw - ax * bx - ay * by - az * bz], -1)


def qrot(q, v):
    u, w = q[..., :3], q[..., 3:]
    t = 2 * np.cross(u, v)
    return v + w * t + np.cross(u, t)


def hoek(a, b):
    return 2 * np.degrees(np.arccos(np.clip(np.abs((a * b).sum(-1)), 0, 1)))


def main():
    with open(os.path.join(HIER, 'skelet.json')) as f:
        skeletten = json.load(f)
    fout = 0
    for s, sk in (('m', 'man'), ('k', 'man'), ('f', 'vrouw')):
        basis = os.path.join(MODELS, f'anim_{s}')
        kop, bin_ = json.load(open(basis + '.json')), open(basis + '.bin', 'rb').read()
        nb, bi = len(kop['bones']), {n: k for k, n in enumerate(kop['bones'])}
        q = np.frombuffer(bin_, np.int16, kop['qLen']).reshape(-1, nb, 4) / 32767.0
        p = np.frombuffer(bin_, np.float32, kop['pLen'], kop['pByteOffset'])
        for c in kop['clips']:
            F = c['frames']
            Q = q[c['qOff'] // (4 * nb):][:F]
            Q = Q / np.linalg.norm(Q, axis=-1, keepdims=True)
            P = p[c['pOff']:][:F * 3 * len(c['posBones'])].reshape(F, -1, 3)[:, 0].astype(float)
            W = {}
            for b in skeletten[sk]:
                bq = Q[:, bi[b['n']]] if b['n'] in bi else np.tile(np.array(b['q'], float), (F, 1))
                bt = P if b['n'] == 'Bip01' else np.tile(np.array(b['t'], float), (F, 1))
                W[b['n']] = (bq, bt) if b['p'] is None else (qmul(W[b['p']][0], bq), W[b['p']][1] + qrot(W[b['p']][0], bt))
            # Hoe het spel hem afspeelt: het personage schuift (lopen) of draait (bocht) mee.
            t = np.arange(F) / kop['fps']
            slip = []
            for k in 'LR':
                T = W[f'Bip01_{k}_Toe0'][1].copy()
                if 'wortel' not in c:
                    T[:, [0, 2]] -= P[:, [0, 2]] - P[0, [0, 2]]
                T[:, 2] += c.get('tempo', 0) * 100 * t
                if c.get('draai'):
                    a = c['draai'] * t[:, None] / 2
                    T = qrot(np.concatenate([0 * a, np.sin(a), 0 * a, np.cos(a)], 1), T)
                v = np.hypot(*(T[1:] - T[:-1])[:, [0, 2]].T) * kop['fps']
                laag = (T[1:, 1] < T[:, 1].min() + 1.2) & (T[:-1, 1] < T[:, 1].min() + 1.2)
                slip.append(np.median(v[laag]) if laag.any() else 0)
            kq = [Q[:, bi[f'Bip01_{k}_Calf']] for k in 'LR']
            knie = [-np.degrees((2 * np.arctan2(q_[:, 2], q_[:, 3]) + np.pi) % (2 * np.pi) - np.pi) for q_ in kq]
            naad = 0 if c['name'] in EENMALIG or c.get('motion') else max(hoek(Q[0], Q[-1]).max(), np.abs(P[0] - P[-1]).max() if 'wortel' in c else 0)
            sprong = np.abs(np.diff(np.stack(knie), axis=1)).max()
            slecht = naad > 2 or (max(slip) > (12 if 'tempo' in c else 2) and 'wortel' in c)
            fout += slecht
            print(f"{s} {c['name']:18}{F / kop['fps']:6.1f}s  naad {naad:6.1f}  schuiven {max(slip):6.1f} cm/s  "
                  f"knie {min(k.min() for k in knie):4.0f}-{max(k.max() for k in knie):4.0f} gr, sprong {sprong:4.1f}{'   <-- !' if slecht else ''}")
    print('Aandachtspunten:', fout)
    return fout


if __name__ == '__main__':
    sys.exit(1 if main() else 0)
