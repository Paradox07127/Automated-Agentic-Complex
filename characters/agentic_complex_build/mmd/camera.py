"""A VMD camera track sampled per 30 fps frame in its source values, for the package's camera/<clip>.json."""
import numpy as np

from .io import bezier

SCHEMA = 'endfield-motion-camera/v1'
# Groups of the 24-byte interpolation block, each stored as x1, x2, y1, y2: one per center axis, then the rotation, the distance
# and the FOV.
CHANNELS = dict(center=(0, 1, 2), euler=(3, 3, 3), distance=(4,), fov_deg=(5,))


def sample(keys, first, count, frame_times=None):
    """Frames first..first+count-1 (or continuous frame_times) of Vmd.cameras keys."""
    byframe = {k[0]: k for k in keys}
    ks = [byframe[f] for f in sorted(byframe)]
    kf = np.array([k[0] for k in ks], float)
    values = dict(center=np.array([k[2] for k in ks], float), euler=np.array([k[3] for k in ks], float),
                  distance=np.array([[k[1]] for k in ks], float), fov_deg=np.array([[k[5]] for k in ks], float))
    f = np.arange(first, first + count, dtype=float) if frame_times is None else np.asarray(frame_times, float)
    out = {}
    if len(ks) == 1:
        for name, v in values.items():
            out[name] = np.repeat(v, len(f), 0)
    else:
        i1 = np.clip(np.searchsorted(kf, f, side='right'), 1, len(ks) - 1)
        i0 = i1 - 1
        t = np.clip((f - kf[i0]) / (kf[i1] - kf[i0]), 0, 1)
        interp = np.array([list(k[4]) for k in ks], float)[i1]
        eased = {}
        for name, v in values.items():
            res = np.empty((len(f), v.shape[1]))
            for axis, channel in enumerate(CHANNELS[name]):
                if channel not in eased:eased[channel] = bezier(t, interp[:, [channel * 4 + k for k in (0, 2, 1, 3)]])
                res[:, axis] = v[i0, axis] + (v[i1, axis] - v[i0, axis]) * eased[channel]
            out[name] = res
    out['distance'] = out['distance'][:, 0]
    out['fov_deg'] = out['fov_deg'][:, 0]
    # The perspective switch does not interpolate: the key that starts the segment holds it. VMD stores 0 for
    # perspective on and 1 for orthographic.
    start = np.clip(np.searchsorted(kf, f, side='right') - 1, 0, None)
    out['perspective'] = [ks[i][6] == 0 for i in start]
    # A cut is at the output frame nearest its key frame.
    step = f[1] - f[0] if len(f) > 1 else 1.0
    out['cuts'] = [int(round((b - f[0]) / step)) for a, b in zip(kf, kf[1:]) if b - a == 1 and f[0] <= b <= f[-1]]
    return out


def document(clip, sampled, to_rig):
    """The endfield-motion-camera/v1 document of `sampled`, VMD values with euler in radians, at the one rate the renderer plays."""
    return dict(schema=SCHEMA, clip=clip, frame_rate=30, frames=len(sampled['distance']), space='mmd-source',
                center=sampled['center'].tolist(), euler=sampled['euler'].tolist(),
                distance=sampled['distance'].tolist(), fov_deg=sampled['fov_deg'].tolist(),
                perspective=sampled['perspective'], cuts=sampled['cuts'], to_rig=to_rig)
