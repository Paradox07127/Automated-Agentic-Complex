"""Makes the cloth of several garments at a time, each in a process of its own: most of it is Python, which threads do not share."""
from concurrent.futures import ProcessPoolExecutor, as_completed
import multiprocessing
import os
import threading
from . import cloth as cloths

MOST = 4          # each holds a copy of the model
WORTH_IT = 20000  # triangles; for fewer the processes take longer to start than they save
_given = None


def _start(package, garments):
    global _given
    _given = package, garments
    # Nothing else ends it when the import is killed.
    def follow():multiprocessing.parent_process().join(); os._exit(1)
    threading.Thread(target=follow, daemon=True).start()


def _cloth(package, garment):
    """The Cloth, or why there is none."""
    try:return cloths.make(package, garment)
    except cloths.Unmade as error:return str(error)


def _make(n):
    package, garments = _given; return _cloth(package, garments[n])


def made(package, garments, tell):
    """For each garment its Cloth or why there is none. tell gets how many are done."""
    count = min(MOST, len(garments), (os.cpu_count() or 2)-1); found = [None]*len(garments)
    if count < 2 or sum(len(p.faces) for one in garments for p in one.parts) < WORTH_IT:
        for n, garment in enumerate(garments):found[n] = _cloth(package, garment); tell(n+1)
        return found
    with ProcessPoolExecutor(count, multiprocessing.get_context('spawn'), _start, (package, garments)) as pool:
        # The largest first, so that none is left to one process at the end.
        jobs = {pool.submit(_make, n): n for n in sorted(range(len(garments)), key=lambda n:-sum(len(p.faces) for p in garments[n].parts))}
        for done, job in enumerate(as_completed(jobs), 1):found[jobs[job]] = job.result(); tell(done)
    return found
