#!/usr/bin/env python3
"""The icon and version resource of a Windows executable, written with kernel32's UpdateResource."""
import ctypes
import struct

RT_ICON, RT_GROUP_ICON, RT_VERSION = 3, 14, 16
LOAD_LIBRARY_AS_DATAFILE = 0x2
# English (US), Unicode: the StringFileInfo table Explorer reads.
VERSION_LANG, VERSION_CODEPAGE = 0x0409, 1200


def ico_images(data):
    """{size: PNG} of a square-image .ico file, in its order."""
    images = {}
    for at in range(6, 6 + 16 * struct.unpack_from('<H', data, 4)[0], 16):
        size, length, offset = data[at], *struct.unpack_from('<II', data, at + 8)
        images[size or 256] = data[offset:offset + length]
    return images


def group_icon(images):
    entries = b''.join(struct.pack('<BBBBHHIH', size % 256, size % 256, 0, 0, 1, 32, len(png), number)
                       for number, (size, png) in enumerate(images.items(), 1))
    return struct.pack('<HHH', 0, 1, len(images)) + entries


def _block(key, value=b'', children=(), text=False):
    """One VS_VERSIONINFO node: wLength, wValueLength, wType, the key, padding, the value, padding, the children."""
    head = 6 + len(key.encode('utf-16-le')) + 2
    out = bytearray(head + (-head % 4))
    out[6:head] = key.encode('utf-16-le') + b'\0\0'
    out += value
    for child in children: out += bytes(-len(out) % 4) + child
    struct.pack_into('<HHH', out, 0, len(out), len(value) // 2 if text else len(value), 1 if text else 0)
    return bytes(out)


def version_numbers(version):
    parts = [int(part) for part in version.split('.')]
    if not 1 <= len(parts) <= 4 or any(not 0 <= part <= 0xFFFF for part in parts):
        raise ValueError('version parts must be at most four numbers of 0..65535: ' + version)
    return (parts + [0, 0, 0])[:4]


def version_info(product_name, app_version, build_version, executable, description=None):
    """description is what Task Manager shows."""
    a, b, c, d = version_numbers(app_version)
    fixed = struct.pack('<13I', 0xFEEF04BD, 0x00010000, a << 16 | b, c << 16 | d, a << 16 | b, c << 16 | d,
                        0x3F, 0, 0x00040004, 1, 0, 0, 0)
    strings = [('CompanyName', product_name), ('FileDescription', description or product_name), ('FileVersion', app_version),
               ('InternalName', product_name), ('OriginalFilename', executable), ('ProductName', product_name),
               ('ProductVersion', app_version), ('BuildVersion', build_version)]
    table = _block(f'{VERSION_LANG:04x}{VERSION_CODEPAGE:04x}', children=[_block(k, v.encode('utf-16-le') + b'\0\0', text=True) for k, v in strings], text=True)
    var = _block('VarFileInfo', children=[_block('Translation', struct.pack('<HH', VERSION_LANG, VERSION_CODEPAGE))], text=True)
    return _block('VS_VERSION_INFO', fixed, [_block('StringFileInfo', children=[table], text=True), var])


def _kernel32():
    from ctypes import wintypes
    k = ctypes.WinDLL('kernel32', use_last_error=True)
    k.LoadLibraryExW.argtypes = [wintypes.LPCWSTR, wintypes.HANDLE, wintypes.DWORD]; k.LoadLibraryExW.restype = wintypes.HMODULE
    k.FreeLibrary.argtypes = [wintypes.HMODULE]
    k.BeginUpdateResourceW.argtypes = [wintypes.LPCWSTR, wintypes.BOOL]; k.BeginUpdateResourceW.restype = wintypes.HANDLE
    k.UpdateResourceW.argtypes = [wintypes.HANDLE, ctypes.c_void_p, ctypes.c_void_p, wintypes.WORD, ctypes.c_void_p, wintypes.DWORD]
    k.EndUpdateResourceW.argtypes = [wintypes.HANDLE, wintypes.BOOL]
    return k


def resources(path):
    """{type: [(name, language), ...]} of RT_ICON, RT_GROUP_ICON and RT_VERSION in the exe; names are ints or strings."""
    from ctypes import wintypes
    k = _kernel32()
    names = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HMODULE, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p)
    langs = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HMODULE, ctypes.c_void_p, ctypes.c_void_p, wintypes.WORD, ctypes.c_void_p)
    k.EnumResourceNamesW.argtypes = [wintypes.HMODULE, ctypes.c_void_p, names, ctypes.c_void_p]
    k.EnumResourceLanguagesW.argtypes = [wintypes.HMODULE, ctypes.c_void_p, ctypes.c_void_p, langs, ctypes.c_void_p]
    module = k.LoadLibraryExW(str(path), None, LOAD_LIBRARY_AS_DATAFILE)
    if not module: raise OSError(ctypes.get_last_error(), 'LoadLibraryExW ' + str(path))
    found = {}
    try:
        for kind in (RT_ICON, RT_GROUP_ICON, RT_VERSION):
            listed = []
            def on_name(_module, _kind, name, _param):
                key = name if name < 0x10000 else ctypes.wstring_at(name)
                def on_lang(_m, _k, _n, lang, _p):
                    listed.append((key, lang)); return True
                k.EnumResourceLanguagesW(module, kind, name, langs(on_lang), None)
                return True
            k.EnumResourceNamesW(module, kind, names(on_name), None)
            found[kind] = listed
    finally:
        k.FreeLibrary(module)
    return found


def read_version(path):
    from ctypes import wintypes
    v = ctypes.WinDLL('version', use_last_error=True)
    v.GetFileVersionInfoSizeW.argtypes = [wintypes.LPCWSTR, ctypes.c_void_p]
    v.GetFileVersionInfoW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p]
    v.VerQueryValueW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR, ctypes.POINTER(ctypes.c_void_p), ctypes.POINTER(wintypes.UINT)]
    size = v.GetFileVersionInfoSizeW(str(path), None)
    if not size: raise OSError(ctypes.get_last_error(), 'GetFileVersionInfoSizeW')
    data = ctypes.create_string_buffer(size)
    if not v.GetFileVersionInfoW(str(path), 0, size, data): raise OSError(ctypes.get_last_error(), 'GetFileVersionInfoW')
    out = {}
    for key in ('ProductName', 'FileDescription', 'FileVersion', 'ProductVersion', 'OriginalFilename', 'BuildVersion'):
        pointer, length = ctypes.c_void_p(), wintypes.UINT()
        if v.VerQueryValueW(data, f'\\StringFileInfo\\{VERSION_LANG:04x}{VERSION_CODEPAGE:04x}\\{key}', ctypes.byref(pointer), ctypes.byref(length)):
            out[key] = ctypes.wstring_at(pointer.value, max(length.value - 1, 0))
    return out


def brand(path, *, icon, product_name, app_version, build_version, executable, description=None):
    """Replace the exe's icons from the .ico file icon (None: keep them) and version resource; return what reads back."""
    k = _kernel32()
    old = resources(path)
    groups = old[RT_GROUP_ICON]
    images = ico_images(icon.read_bytes()) if icon else None
    handle = k.BeginUpdateResourceW(str(path), False)
    if not handle: raise OSError(ctypes.get_last_error(), 'BeginUpdateResourceW ' + str(path))
    keep = []
    def update(kind, name, lang, data):
        buffer = ctypes.create_string_buffer(data, len(data)) if data is not None else None
        keep.append(buffer)
        name_arg = name if isinstance(name, int) else ctypes.c_wchar_p(name)
        if isinstance(name_arg, ctypes.c_wchar_p): keep.append(name_arg)
        if not k.UpdateResourceW(handle, kind, name_arg, lang, buffer, len(data) if data is not None else 0):
            raise OSError(ctypes.get_last_error(), f'UpdateResourceW type={kind} name={name}')
    try:
        if images:
            for kind in (RT_ICON, RT_GROUP_ICON):
                for name, lang in old[kind]: update(kind, name, lang, None)
            group_name, group_lang = groups[0] if groups else (1, VERSION_LANG)
            for number, png in enumerate(images.values(), 1): update(RT_ICON, number, group_lang, png)
            update(RT_GROUP_ICON, group_name, group_lang, group_icon(images))
        for name, lang in old[RT_VERSION]: update(RT_VERSION, name, lang, None)
        update(RT_VERSION, 1, VERSION_LANG, version_info(product_name, app_version, build_version, executable, description))
    except BaseException:
        k.EndUpdateResourceW(handle, True)
        raise
    if not k.EndUpdateResourceW(handle, False): raise OSError(ctypes.get_last_error(), 'EndUpdateResourceW ' + str(path))
    now = resources(path)
    return dict(version=read_version(path), icons=len(now[RT_ICON]), icon_groups=[str(name) for name, _ in now[RT_GROUP_ICON]],
                icon_sizes=list(images) if images else None)
