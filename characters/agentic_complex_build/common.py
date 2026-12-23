"""Hashing and checks shared by the build tools."""
import hashlib
import re

from character_library import file_manager_file

# Action and facial clip names are the stems of their files in the package.
CLIP_NAME = re.compile(r'[A-Za-z0-9_.-]{1,120}')
# A stem Windows opens as a device whatever extension follows it.
WINDOWS_DEVICE = re.compile(r'(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?', re.IGNORECASE)


def need(value, reason):
    if not value:
        raise ValueError(reason)


def sha256_bytes(data):
    return hashlib.sha256(data).hexdigest()


def clip_name(name):
    """name, which must be able to name a clip file."""
    need(isinstance(name, str) and CLIP_NAME.fullmatch(name) and not WINDOWS_DEVICE.fullmatch(name)
         and not file_manager_file(name + '.keys'), 'unsafe_clip_name:%r' % (name,))
    return name
