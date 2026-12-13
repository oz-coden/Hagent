"""Import reviewed text files from one Linux x86-64 directory descriptor."""
import ctypes
import json
import os
import stat
import sys

libc = ctypes.CDLL(None, use_errno=True)
root = os.open(sys.argv[1], os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY)
if os.fstat(root).st_uid != os.getuid():
    raise PermissionError()
# openat2: NO_XDEV | NO_MAGICLINKS | NO_SYMLINKS | BENEATH
how = (ctypes.c_uint64 * 3)(os.O_NONBLOCK | os.O_CLOEXEC | os.O_RDONLY, 0, 15)
total = 0
files = []
for path in json.load(sys.stdin):
    fd = libc.syscall(437, root, os.fsencode(path), ctypes.byref(how), ctypes.sizeof(how))
    if fd < 0:
        raise OSError(ctypes.get_errno())
    with os.fdopen(fd, "rb") as stream:
        s = os.fstat(fd)
        if (not stat.S_ISREG(s.st_mode) or s.st_uid != os.getuid()
                or s.st_nlink != 1 or s.st_size > 1048576):
            raise PermissionError()
        data = stream.read(1048577)
        total += len(data)
        if len(data) != s.st_size or total > 33554432 or b"\0" in data:
            raise ValueError()
        files.append([path, data.decode("utf8"), bool(s.st_mode & 0o111)])
json.dump(files, sys.stdout, ensure_ascii=False)
