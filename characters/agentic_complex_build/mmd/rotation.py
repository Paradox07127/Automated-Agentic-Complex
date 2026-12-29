"""NumPy rotation helpers with scipy.spatial.transform.Rotation's conventions (scalar-last quaternions,
Markley's matrix-to-quaternion branch and sign), so the importer runs on numpy alone."""
import numpy as np


NEXT, AFTER = np.array([1, 2, 0]), np.array([2, 0, 1])


def cross(a, b):
    """np.cross of arrays of 3-vectors, in a seventh of its time for a single one."""
    return a.take(NEXT, -1) * b.take(AFTER, -1) - a.take(AFTER, -1) * b.take(NEXT, -1)


def normalize(quat):
    quat = np.asarray(quat, float)
    if quat.shape[-1:] != (4,): raise ValueError(f'Expected `quat` to have shape (..., 4), got {quat.shape}.')
    norm = np.sqrt(np.vecdot(quat, quat))[..., None]
    if (norm == 0).any(): raise ValueError('Found zero norm quaternions in `quat`.')
    return quat / norm


def as_matrix(quat):
    """Rotation.from_quat(quat).as_matrix()."""
    q = normalize(quat)
    x, y, z, w = q[..., 0], q[..., 1], q[..., 2], q[..., 3]
    x2, y2, z2, w2 = x * x, y * y, z * z, w * w
    xy, zw, xz, yw, yz, xw = x * y, z * w, x * z, y * w, y * z, x * w
    m = np.empty(x.shape + (3, 3))
    m[..., 0, 0], m[..., 0, 1], m[..., 0, 2] = x2 - y2 - z2 + w2, 2 * (xy - zw), 2 * (xz + yw)
    m[..., 1, 0], m[..., 1, 1], m[..., 1, 2] = 2 * (xy + zw), -x2 + y2 - z2 + w2, 2 * (yz - xw)
    m[..., 2, 0], m[..., 2, 1], m[..., 2, 2] = 2 * (xz - yw), 2 * (yz + xw), -x2 - y2 + z2 + w2
    return m


EYE = np.eye(3)
ORTHOGONAL = 1e-12 + 1e-5 * EYE  # np.isclose's tolerance


def from_matrix(matrix):
    """Rotation.from_matrix(matrix).as_quat(); a matrix whose m @ m.T is off identity by more than ORTHOGONAL (1e-12 off
    the diagonal, about 1e-5 on it) is first projected to its orthogonal polar factor."""
    m = np.asarray(matrix, float)
    if not (np.vecdot(m[..., 0, :], cross(m[..., 1, :], m[..., 2, :])) > 0).all(): raise ValueError('Non-positive determinant in rotation matrix.')
    error = m @ m.swapaxes(-1, -2) - EYE
    if (np.abs(error) > ORTHOGONAL).any():
        skew = (np.abs(error) > ORTHOGONAL).any(axis=(-2, -1))
        m = m.copy()
        if np.max(np.abs(error)) < 3e-5:
            # Two Newton-Schulz steps square the error twice, from norm < 1e-4 to roundoff.
            r = (EYE - .5 * error[skew]) @ m[skew]
            m[skew] = (1.5 * EYE - .5 * (r @ r.swapaxes(-1, -2))) @ r
        else:
            u, _, vt = np.linalg.svd(m[skew], full_matrices=False)
            m[skew] = u @ vt
    x, y, z = m[..., 0, 0], m[..., 1, 1], m[..., 2, 2]
    trace = x + y + z
    # Markley's trace branch covers small turns. Keep the first diagonal on ties.
    q = np.empty(trace.shape + (4,))
    q[..., 0], q[..., 1], q[..., 2] = m[..., 2, 1] - m[..., 1, 2], m[..., 0, 2] - m[..., 2, 0], m[..., 1, 0] - m[..., 0, 1]
    q[..., 3] = 1 + trace
    other = trace <= np.maximum(np.maximum(x, y), z)
    if other.any():
        r = m[other]
        i = np.argmax(r.diagonal(axis1=-2, axis2=-1), -1)
        j, k = (i + 1) % 3, (i + 2) % 3
        n = np.arange(len(i))
        turn = np.empty((len(i), 4))
        turn[n, i] = 1 - trace[other] + 2 * r[n, i, i]
        turn[n, j] = r[n, j, i] + r[n, i, j]
        turn[n, k] = r[n, k, i] + r[n, i, k]
        turn[:, 3] = r[n, k, j] - r[n, j, k]
        q[other] = turn
    return normalize(q)


def from_rotvec(rotvec):
    """Rotation.from_rotvec(rotvec).as_quat()."""
    rotvec = np.asarray(rotvec, float)
    angle = np.linalg.norm(rotvec, axis=-1, keepdims=True)
    small = angle <= 1e-3
    angle2 = angle ** 2
    scale = np.where(small, 0.5 - angle2 / 48 + angle2 ** 2 / 3840, np.sin(angle / 2) / (angle + small))
    return np.concatenate([rotvec * scale, np.cos(angle / 2)], -1)


def as_rotvec(quat):
    """Rotation.from_quat(quat).as_rotvec()."""
    quat = normalize(quat)
    # Canonical sign: the first nonzero of w, x, y, z is positive.
    x, y, z, w = (quat[..., k] for k in range(4))
    flip = (w < 0) | (w == 0) & ((x < 0) | (x == 0) & ((y < 0) | (y == 0) & (z < 0)))
    quat = np.where(flip[..., None], -quat, quat)
    angle = 2 * np.arctan2(np.linalg.norm(quat[..., :3], axis=-1, keepdims=True), quat[..., 3:])
    small = angle <= 1e-3
    angle2 = angle ** 2
    scale = np.where(small, 2 + angle2 / 12 + 7 * angle2 ** 2 / 2880, angle / (np.sin(angle / 2) + small))
    return scale * quat[..., :3]


def qmul(a, b):
    ax, ay, az, aw = (a[..., k] for k in range(4))
    bx, by, bz, bw = (b[..., k] for k in range(4))
    return np.stack([aw * bx + ax * bw + ay * bz - az * by,
                     aw * by - ax * bz + ay * bw + az * bx,
                     aw * bz + ax * by - ay * bx + az * bw,
                     aw * bw - ax * bx - ay * by - az * bz], -1)


def qconj(q):
    return q * np.array([-1.0, -1.0, -1.0, 1.0])


def inv(quat):
    """Rotation.from_quat(quat).inv().as_quat()."""
    return qconj(normalize(quat))


def compose(p, q):
    """(Rotation.from_quat(p) * Rotation.from_quat(q)).as_quat()."""
    return qmul(normalize(p), normalize(q))


def slerp_quat(a, b, w):
    """Shortest-path slerp of quaternions a, b (..., 4); w broadcasts against (..., 1)."""
    a, b = normalize(a), normalize(b)
    d = np.sum(a * b, -1, keepdims=True)
    b = np.where(d < 0, -b, b)
    theta = np.arccos(np.clip(np.abs(d), -1, 1))
    small = theta < 1e-6
    s = np.sin(np.where(small, 1, theta))
    w = np.asarray(w, float)
    q = np.where(small, 1 - w, np.sin((1 - w) * theta) / s) * a + np.where(small, w, np.sin(w * theta) / s) * b
    return q / np.linalg.norm(q, axis=-1, keepdims=True)


def slerp(a, b, w):
    """Slerp([0, 1], Rotation.from_matrix([a, b]))(w).as_matrix() for rotation matrices a, b."""
    return as_matrix(slerp_quat(*from_matrix(np.stack([a, b])), w))
