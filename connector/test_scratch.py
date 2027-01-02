import base64
import gzip
import hashlib
import io
import os
import shutil
import stat
import struct
import tarfile
import tempfile
import time
import unittest
from unittest import mock

import agent


def qcow_header(version=3, backing_offset=0, backing_size=0, incompatible=0):
    head = bytearray(512)
    struct.pack_into(">4sIQI", head, 0, b"QFI\xfb", version, backing_offset, backing_size)
    struct.pack_into(">Q", head, 72, incompatible)
    return bytes(head)


def dispatch(allowed, name, args):
    conn = agent.Connection.__new__(agent.Connection)
    conn.allowed = allowed
    conn.cfg = {}
    sent = []
    conn.send = sent.append
    conn.call({"id": 1, "name": name, "args": args})
    return sent[0]


class ScratchCase(unittest.TestCase):
    def setUp(self):
        self.base = os.path.realpath(tempfile.mkdtemp(prefix="modc-scratch-test-"))
        self.addCleanup(shutil.rmtree, self.base, True)
        self.folder = os.path.join(self.base, "chosen")
        os.mkdir(self.folder)
        self.work = os.path.join(self.folder, "modc-scratch")
        self.outside = os.path.join(self.base, "outside")
        with open(self.outside, "wb") as handle:
            handle.write(b"secret")

    def args(self, **extra):
        return dict({"folder": self.folder, "name": "guest.qcow2", "offset": 0, "length": 16, "data": "ZGlzaw=="}, **extra)

    def put(self, name, data=b"disk"):
        os.makedirs(self.work, mode=0o700, exist_ok=True)
        path = os.path.join(self.work, name)
        with open(path, "wb") as handle:
            handle.write(data)
        return path

    def outside_text(self):
        with open(self.outside, "rb") as handle:
            return handle.read()

    def every_action(self, args):
        yield agent.scratch_write, args
        yield agent.scratch_read, args
        yield agent.scratch_stat, args
        yield agent.scratch_hash, args
        yield agent.scratch_delete, args
        yield agent.scratch_scrub, args
        yield agent.scratch_convert, dict(args, src=args["name"], dest="out.qcow2")


class ScratchTests(ScratchCase):
    def test_scratch_chunks_stay_inside_the_chosen_folder(self):
        folder = self.folder
        agent.scratch_write({"folder": folder, "name": "guest.qcow2", "offset": 0, "data": "ZGlzaw=="})
        row = agent.scratch_read({"folder": folder, "name": "guest.qcow2", "offset": 0, "length": 4})
        self.assertEqual(row["bytes"], 4)
        self.assertEqual(agent.scratch_stat({"folder": folder, "name": "guest.qcow2"})["size"], 4)
        with self.assertRaises(RuntimeError):
            agent.scratch_write({"folder": folder, "name": "../escape", "offset": 0, "data": "ZGlzaw=="})
        agent.scratch_delete({"folder": folder, "name": "guest.qcow2"})
        self.assertEqual(agent.scratch_stat({"folder": folder, "name": "guest.qcow2"})["size"], 0)
        self.assertFalse(os.path.exists(os.path.join(self.work, "guest.qcow2")))

    def test_scratch_convert_allows_a_long_disk_copy(self):
        self.put("disk.src.qcow2")
        seen = []

        def fake_run(cmd, check=False, timeout=None):
            seen.append(timeout)
            dest = cmd[-1]
            with open(dest, "wb") as out:
                out.write(b"disk")

        with mock.patch("agent.subprocess.run", side_effect=fake_run):
            agent.scratch_convert({"folder": self.folder, "src": "disk.src.qcow2", "dest": "disk.qcow2"})
        self.assertTrue(seen)
        self.assertGreaterEqual(seen[0], 6 * 60 * 60)

    def test_scratch_rewrite_drops_the_old_tail(self):
        agent.scratch_write({"folder": self.folder, "name": "guest.qcow2", "offset": 0, "data": "bG9uZy10YWls"})
        agent.scratch_write({"folder": self.folder, "name": "guest.qcow2", "offset": 0, "data": "c2hvcnQ="})
        self.assertEqual(agent.scratch_stat({"folder": self.folder, "name": "guest.qcow2"})["size"], 5)
        agent.scratch_write({"folder": self.folder, "name": "guest.qcow2", "offset": 5, "data": "ZGlzaw=="})
        row = agent.scratch_read({"folder": self.folder, "name": "guest.qcow2", "offset": 0, "length": 20})
        self.assertEqual(base64.b64decode(row["data"]), b"shortdisk")

    def test_work_happens_in_a_private_subfolder(self):
        mine = os.path.join(self.folder, "guest.qcow2")
        with open(mine, "wb") as handle:
            handle.write(b"owner file")
        old = os.umask(0)
        try:
            agent.scratch_write(self.args())
        finally:
            os.umask(old)
        self.assertEqual(stat.S_IMODE(os.stat(self.work).st_mode), 0o700)
        self.assertEqual(os.listdir(self.work), ["guest.qcow2"])
        agent.scratch_delete(self.args())
        with open(mine, "rb") as handle:
            self.assertEqual(handle.read(), b"owner file")

    def test_read_stat_and_delete_create_nothing(self):
        with self.assertRaises(RuntimeError):
            agent.scratch_read(self.args())
        self.assertEqual(agent.scratch_stat(self.args()), {"size": 0})
        self.assertEqual(agent.scratch_delete(self.args()), {"ok": True})
        self.assertEqual(os.listdir(self.folder), [])

    def test_chosen_folder_must_exist(self):
        missing = os.path.join(self.base, "missing", "deeper")
        for fn, args in self.every_action(self.args(folder=missing)):
            with self.assertRaises(RuntimeError, msg=fn.__name__):
                fn(args)
        self.assertFalse(os.path.exists(os.path.join(self.base, "missing")))
        with self.assertRaises(RuntimeError):
            agent.scratch_write(self.args(folder=self.outside))

    def test_refuses_unsafe_paths(self):
        hidden = os.path.join(self.base, ".hidden")
        os.mkdir(hidden)
        inner = os.path.join(hidden, "inner")
        os.mkdir(inner)
        for path in ["", "/", "relative", self.folder + "/../chosen", self.folder + "/./", hidden, inner, self.folder + "\x00", "/etc/ssh"]:
            with self.assertRaises(RuntimeError, msg=repr(path)):
                agent.scratch_write(self.args(folder=path))
        paths = ["/etc", "/etc/ssh", "//etc", "/boot/x", "/proc/1", "/sys/x", "/dev/shm", "/usr/share", "/bin", "/sbin/x", "/lib/x", "/lib64/x", "/lib32", "/run", "/run/user/1000", "/run/mediax", "/var/lib/x", "/var/log", "/var//log/x", "/root/x"]
        for path in paths:
            with self.assertRaises(RuntimeError, msg=repr(path)):
                agent.check_scratch_path(path)
        self.assertEqual(os.listdir(hidden), ["inner"])
        self.assertEqual(os.listdir(inner), [])

    def test_allows_ordinary_paths(self):
        for path in ["/run/media/chris/disk", "/mnt/data", "/home/chris/scratch", "/srv/etc", "/var/scratch", "/etcetera", "/tmp/x"]:
            self.assertEqual(agent.check_scratch_path(path), path)

    def test_refuses_the_connector_data_dir(self):
        data = os.path.join(self.folder, "data")
        os.makedirs(os.path.join(data, "vms"))
        with mock.patch.object(agent, "DATA_DIR", data):
            for path in (data, os.path.join(data, "vms")):
                with self.assertRaises(RuntimeError):
                    agent.scratch_write(self.args(folder=path))
            link = os.path.join(self.base, "link")
            os.symlink(data, link)
            with self.assertRaises(RuntimeError):
                agent.scratch_write(self.args(folder=link))
        self.assertEqual(os.listdir(data), ["vms"])

    def test_refuses_links_into_hidden_or_protected_folders(self):
        hidden = os.path.join(self.base, ".ssh")
        os.mkdir(hidden)
        for target in (hidden, "/etc", "/usr/share"):
            link = os.path.join(self.base, "link")
            os.symlink(target, link)
            with self.assertRaises(RuntimeError, msg=target):
                agent.scratch_stat(self.args(folder=link))
            os.unlink(link)

    def test_follows_an_ordinary_link_to_the_chosen_folder(self):
        link = os.path.join(self.base, "link")
        os.symlink(self.folder, link)
        agent.scratch_write(self.args(folder=link))
        self.assertTrue(os.path.isfile(os.path.join(self.work, "guest.qcow2")))

    def test_macos_system_links(self):
        with mock.patch.object(agent, "IS_MAC", True):
            for path in ("/var/folders/ab/T/x", "/private/var/folders/ab/T/x", "/tmp/x", "/private/tmp/x", "/Users/chris/scratch"):
                self.assertEqual(agent.check_scratch_path(path), path)
            for path in ("/etc/x", "/private/etc/x", "/private/var/log", "/var/lib/x", "/private/var/lib/x", "/USR/local"):
                with self.assertRaises(RuntimeError, msg=path):
                    agent.check_scratch_path(path)
            with mock.patch("agent.os.path.realpath", side_effect=lambda p: "/private" + p if p.startswith(("/tmp", "/var")) else p), mock.patch("agent.os.path.isdir", return_value=True):
                self.assertEqual(agent.resolve_scratch_folder("/tmp/x"), "/private/tmp/x")
                self.assertEqual(agent.resolve_scratch_folder("/var/folders/x"), "/private/var/folders/x")

    def test_refuses_a_linked_or_foreign_subfolder(self):
        elsewhere = os.path.join(self.base, "elsewhere")
        os.mkdir(elsewhere)
        os.symlink(elsewhere, self.work)
        for fn, args in self.every_action(self.args()):
            with self.assertRaises(RuntimeError, msg=fn.__name__):
                fn(args)
        self.assertEqual(os.listdir(elsewhere), [])
        os.unlink(self.work)

        with open(self.work, "wb") as handle:
            handle.write(b"x")
        with self.assertRaises(RuntimeError):
            agent.scratch_write(self.args())
        os.unlink(self.work)

        self.put("guest.qcow2")
        with mock.patch("agent.os.geteuid", return_value=os.geteuid() + 1):
            for fn, args in self.every_action(self.args()):
                with self.assertRaises(RuntimeError, msg=fn.__name__):
                    fn(args)
        self.assertEqual(os.listdir(self.work), ["guest.qcow2"])

    def test_refuses_hidden_and_odd_names(self):
        self.put("keep")
        for name in (".hidden", ".", "..", "a/b", "guest\n", "", "x" * 181):
            for fn, args in self.every_action(self.args(name=name)):
                with self.assertRaises(RuntimeError, msg="%s %r" % (fn.__name__, name)):
                    fn(args)
        with self.assertRaises(RuntimeError):
            agent.scratch_convert({"folder": self.folder, "src": "keep", "dest": ".out"})

    def test_refuses_links_and_special_files(self):
        os.mkdir(self.work, 0o700)
        os.symlink(self.outside, os.path.join(self.work, "soft"))
        os.link(self.outside, os.path.join(self.work, "hard"))
        os.mkdir(os.path.join(self.work, "dir"))
        os.mkfifo(os.path.join(self.work, "fifo"))
        self.put("good")
        with mock.patch("agent.subprocess.run", side_effect=AssertionError("must not run")):
            for name in ("soft", "hard", "dir", "fifo"):
                for fn, args in self.every_action(self.args(name=name)):
                    with self.assertRaises(RuntimeError, msg="%s %s" % (fn.__name__, name)):
                        fn(args)
                with self.assertRaises(RuntimeError):
                    agent.scratch_write(self.args(name=name, offset=2))
                with self.assertRaises(RuntimeError):
                    agent.scratch_convert({"folder": self.folder, "src": "good", "dest": name})
        self.assertEqual(self.outside_text(), b"secret")
        self.assertEqual(sorted(os.listdir(self.work)), ["dir", "fifo", "good", "hard", "soft"])

    def test_a_hard_link_swapped_in_after_the_check_is_not_truncated(self):
        os.mkdir(self.work, 0o700)
        os.link(self.outside, os.path.join(self.work, "guest.qcow2"))
        with mock.patch.object(agent, "stat_scratch_file", return_value=None):
            with self.assertRaises(RuntimeError):
                agent.scratch_write(self.args())
        self.assertEqual(self.outside_text(), b"secret")

    def test_hash_is_computed_on_the_connector(self):
        body = os.urandom(3 * 1024 * 1024 + 7)
        self.put("guest.qcow2", body)
        self.assertEqual(agent.scratch_hash(self.args())["sha256"], hashlib.sha256(body).hexdigest())
        self.put("empty", b"")
        self.assertEqual(agent.scratch_hash(self.args(name="empty"))["sha256"], hashlib.sha256(b"").hexdigest())
        with self.assertRaises(RuntimeError):
            agent.scratch_hash(self.args(name="missing"))

    def test_hash_creates_nothing(self):
        with self.assertRaises(RuntimeError):
            agent.scratch_hash(self.args())
        self.assertEqual(os.listdir(self.folder), [])

    def test_hash_probe_says_whether_it_flushes_and_creates_nothing(self):
        self.assertEqual(agent.scratch_hash(self.args(probe=True)), {"flushed": agent._SCRATCH_DIR_FD})
        self.assertEqual(os.listdir(self.folder), [])
        self.put("guest.qcow2")
        self.assertEqual(agent.scratch_hash(self.args(probe=True)), {"flushed": agent._SCRATCH_DIR_FD})
        with self.assertRaises(RuntimeError):
            agent.scratch_hash(self.args(probe=True, folder=os.path.join(self.base, "gone")))

    def test_tightens_a_subfolder_others_can_write(self):
        self.put("guest.qcow2")
        for mode in (0o777, 0o770, 0o702, 0o1777):
            os.chmod(self.work, mode)
            self.assertEqual(agent.scratch_stat(self.args()), {"size": 4})
            self.assertEqual(stat.S_IMODE(os.stat(self.work).st_mode), 0o700)
        os.chmod(self.work, 0o755)
        agent.scratch_stat(self.args())
        self.assertEqual(stat.S_IMODE(os.stat(self.work).st_mode), 0o755)

    def test_refuses_a_subfolder_that_stays_writable_by_others(self):
        self.put("guest.qcow2")
        os.chmod(self.work, 0o777)
        for effect in (None, PermissionError("no")):
            with mock.patch("agent.os.fchmod", side_effect=effect), mock.patch("agent.os.chmod", side_effect=effect):
                for fn, args in self.every_action(self.args()):
                    with self.assertRaises(RuntimeError, msg=fn.__name__):
                        fn(args)
        self.assertEqual(os.listdir(self.work), ["guest.qcow2"])

    def test_scrub_rewrites_inside_the_subfolder(self):
        raw = io.BytesIO()
        with tarfile.open(fileobj=raw, mode="w:gz") as tar:
            body = b"name: web\n"
            info = tarfile.TarInfo("backup/index.yaml")
            info.size = len(body)
            tar.addfile(info, io.BytesIO(body))
        path = self.put("web.tar.gz", raw.getvalue())
        with mock.patch.object(agent, "LXC_HELPER", os.path.join(self.base, "none.py")):
            self.assertEqual(agent.scratch_scrub({"folder": self.folder, "name": "web.tar.gz"}), {"ok": True})
        self.assertEqual(os.listdir(self.work), ["web.tar.gz"])
        with gzip.open(path) as handle:
            self.assertTrue(handle.read())


class ScratchFallbackTests(ScratchTests):
    def setUp(self):
        super().setUp()
        patcher = mock.patch.object(agent, "_SCRATCH_DIR_FD", False)
        patcher.start()
        self.addCleanup(patcher.stop)


class ScratchPermissionTests(ScratchCase):
    def call(self, allowed, name, **extra):
        return dispatch(allowed, name, self.args(**extra))

    def test_needs_manage_and_the_guest_ability(self):
        for guest in ("vms", "containers"):
            other = "containers" if guest == "vms" else "vms"
            self.assertIn("managing", self.call({guest: True}, "scratch-write", guest=guest)["error"])
            refused = self.call({"manage": True, other: True, "files": True}, "scratch-write", guest=guest)
            self.assertFalse(refused["ok"])
            self.assertFalse(os.path.exists(self.work))
            self.assertTrue(self.call({"manage": True, guest: True}, "scratch-write", guest=guest)["ok"])
            for name in ("scratch-read", "scratch-stat", "scratch-hash", "scratch-delete"):
                self.assertFalse(self.call({"manage": True, other: True}, name, guest=guest)["ok"])
                self.assertTrue(self.call({"manage": True, guest: True}, name, guest=guest)["ok"])
            shutil.rmtree(self.work)

    def test_needs_a_known_guest(self):
        allowed = {name: True for name in agent.ABILITY_NAMES}
        self.assertFalse(self.call(allowed, "scratch-write")["ok"])
        for guest in ("files", "manage", "", None, ["vms"], 3):
            self.assertFalse(self.call(allowed, "scratch-write", guest=guest)["ok"])
        self.assertFalse(os.path.exists(self.work))

    def test_convert_and_scrub_need_their_own_ability(self):
        self.put("guest.qcow2")
        with mock.patch.dict(agent.SCRATCH_ACTIONS, {"scratch-convert": lambda a: {"ok": True}, "scratch-scrub": lambda a: {"ok": True}}):
            for name, guest, other in (("scratch-convert", "vms", "containers"), ("scratch-scrub", "containers", "vms")):
                self.assertTrue(self.call({"manage": True, guest: True}, name, guest=guest)["ok"])
                self.assertFalse(self.call({"manage": True, other: True}, name, guest=guest)["ok"])
                self.assertFalse(self.call({"manage": True, other: True}, name, guest=other)["ok"])
                self.assertFalse(self.call({"manage": True, guest: True, other: True}, name, guest=other)["ok"])
                self.assertFalse(self.call({"manage": True, guest: True}, name)["ok"])

    def test_scratch_actions_are_not_plain_manage_actions(self):
        self.assertFalse([name for name in agent.ACTIONS if name.startswith("scratch-")])


class ScratchConvertTests(ScratchCase):
    def convert(self, data, fail=None, **extra):
        self.put("src.img", data)
        self.seen = []

        def fake_run(cmd, check=False, timeout=None):
            self.seen.append(list(cmd))
            target = cmd[-1] if cmd[1] == "convert" else cmd[-2]
            self.assertTrue(os.path.isfile(target))
            with open(target, "wb") as out:
                out.write(b"converted")
            if cmd[1] == fail:
                raise RuntimeError("boom")

        with mock.patch("agent.subprocess.run", side_effect=fake_run):
            return agent.scratch_convert(dict({"folder": self.folder, "src": "src.img", "dest": "disk.qcow2"}, **extra))

    def test_names_the_detected_format(self):
        for data, fmt in ((qcow_header(), "qcow2"), (qcow_header(version=2), "qcow2"), (b"raw bytes", "raw"), (b"# Disk DescriptorFile\n", "raw")):
            self.convert(data, diskSizeGb=8)
            convert, resize = self.seen
            self.assertEqual(convert[:6], ["qemu-img", "convert", "-f", fmt, "-O", "qcow2"])
            self.assertEqual(convert[6], os.path.join(self.work, "src.img"))
            self.assertEqual(resize, ["qemu-img", "resize", "-f", "qcow2", convert[7], "8G"])
            with open(os.path.join(self.work, "disk.qcow2"), "rb") as handle:
                self.assertEqual(handle.read(), b"converted")

    def test_writes_through_a_fresh_temporary_file(self):
        planted = os.path.join(self.work, "disk.qcow2.part")
        os.mkdir(self.work, 0o700)
        os.symlink(self.outside, planted)
        self.convert(b"raw")
        first = self.seen[0][-1]
        self.convert(b"raw")
        second = self.seen[0][-1]
        self.assertNotEqual(first, second)
        for temp in (first, second):
            self.assertEqual(os.path.dirname(temp), self.work)
            self.assertNotIn(os.path.basename(temp), ("disk.qcow2", "disk.qcow2.part"))
            self.assertFalse(os.path.exists(temp))
        self.assertEqual(self.outside_text(), b"secret")

    def test_failure_removes_the_temporary_file_and_keeps_the_old_copy(self):
        self.put("disk.qcow2", b"old")
        for step in ("convert", "resize"):
            with self.assertRaises(RuntimeError):
                self.convert(b"raw", fail=step, diskSizeGb=8)
            self.assertEqual(sorted(os.listdir(self.work)), ["disk.qcow2", "src.img"])
        with open(os.path.join(self.work, "disk.qcow2"), "rb") as handle:
            self.assertEqual(handle.read(), b"old")

    def test_refuses_backing_and_external_data_files(self):
        cases = (
            (qcow_header(backing_offset=512, backing_size=10), "backing"),
            (qcow_header(version=2, backing_offset=512), "backing"),
            (qcow_header(backing_size=10), "backing"),
            (qcow_header(incompatible=4), "external data"),
            (qcow_header(version=1), "header"),
            (qcow_header()[:40], "header"),
            (qcow_header()[:80], "header"),
        )
        for data, word in cases:
            with self.assertRaises(RuntimeError) as caught:
                self.convert(data)
            self.assertIn(word, str(caught.exception))
            self.assertEqual(self.seen, [])
            self.assertEqual(os.listdir(self.work), ["src.img"])

    @unittest.skipUnless(shutil.which("qemu-img"), "qemu-img is not installed")
    def test_real_qemu_img(self):
        self.put("src.img", b"\1" * 65536)
        run = agent.subprocess.run
        with mock.patch("agent.subprocess.run", side_effect=lambda cmd, **kw: run(cmd, capture_output=True, **kw)):
            agent.scratch_convert({"folder": self.folder, "src": "src.img", "dest": "disk.qcow2", "diskSizeGb": 1})
            agent.scratch_convert({"folder": self.folder, "src": "disk.qcow2", "dest": "again.qcow2"})
        with open(os.path.join(self.work, "again.qcow2"), "rb") as handle:
            head = handle.read(32)
        self.assertEqual(head[:4], b"QFI\xfb")
        self.assertEqual(struct.unpack(">Q", head[24:32])[0], 1024 ** 3)
        self.assertEqual(sorted(os.listdir(self.work)), ["again.qcow2", "disk.qcow2", "src.img"])


class FakeWs:
    def __init__(self):
        self.binary = []

    def send_binary(self, data):
        self.binary.append(bytes(data))


def wait_for(fn, seconds=3):
    end = time.time() + seconds
    while time.time() < end:
        found = fn()
        if found:
            return found
        time.sleep(0.01)
    raise AssertionError("timed out")


class ScratchChannelTests(ScratchCase):
    def connect(self, allowed=None):
        conn = agent.Connection.__new__(agent.Connection)
        conn.allowed = {"manage": True, "vms": True} if allowed is None else allowed
        conn.channels = {}
        conn.ws = FakeWs()
        conn.sent = []
        conn.send = conn.sent.append
        self.addCleanup(lambda: [ch.close() for ch in list(conn.channels.values())])
        return conn

    def open(self, conn, mode, ch=1, **extra):
        msg = dict({"op": "open", "ch": ch, "kind": "backup", "mode": mode, "store": "scratch", "guest": "vms", "folder": self.folder, "name": "guest.qcow2", "size": 4, "chunk": 256 * 1024, "window": 32}, **extra)
        conn.handle(msg)
        return conn.sent[0]

    def closed(self, conn):
        return wait_for(lambda: next((m for m in conn.sent if m["op"] == "closed"), None))

    def read(self, name="guest.qcow2"):
        with open(os.path.join(self.work, name), "rb") as handle:
            return handle.read()

    def test_streams_a_file_out(self):
        body = os.urandom(600 * 1024)
        self.put("guest.qcow2", body)
        conn = self.connect()
        self.assertEqual(self.open(conn, "read")["size"], len(body))
        self.assertEqual(self.closed(conn)["code"], 1000)
        self.assertEqual(b"".join(frame[4:] for frame in conn.ws.binary), body)

    def test_a_write_lands_beside_the_file_and_replaces_it_on_commit(self):
        self.put("guest.qcow2", b"older copy")
        conn = self.connect()
        self.assertTrue(self.open(conn, "write")["ready"])
        conn.channels[1].write(b"ne")
        conn.channels[1].write(b"w!")
        self.assertEqual(self.read(), b"older copy")
        temps = [name for name in os.listdir(self.work) if name != "guest.qcow2"]
        self.assertEqual(len(temps), 1)
        self.assertTrue(temps[0].startswith("."))
        conn.handle({"op": "commit", "ch": 1})
        self.assertEqual(self.closed(conn)["code"], 1000)
        self.assertEqual(self.read(), b"new!")
        self.assertEqual(os.listdir(self.work), ["guest.qcow2"])

    def test_a_first_write_creates_the_subfolder(self):
        conn = self.connect()
        self.open(conn, "write")
        conn.channels[1].write(b"disk")
        conn.handle({"op": "commit", "ch": 1})
        self.assertEqual(self.closed(conn)["code"], 1000)
        self.assertEqual(self.read(), b"disk")
        self.assertEqual(os.listdir(self.folder), ["modc-scratch"])

    def test_an_unfinished_write_leaves_the_old_copy(self):
        self.put("guest.qcow2", b"old")
        endings = (
            lambda conn: conn.handle({"op": "close", "ch": 1}),
            lambda conn: (conn.handle({"op": "commit", "ch": 1}), self.closed(conn)),
            lambda conn: conn.channels[1].write(b"too long"),
        )
        for end in endings:
            conn = self.connect()
            self.open(conn, "write")
            conn.channels[1].write(b"ne")
            end(conn)
            self.assertEqual(self.read(), b"old")
            self.assertEqual(os.listdir(self.work), ["guest.qcow2"])

    def test_a_link_planted_before_commit_is_not_replaced(self):
        conn = self.connect()
        self.open(conn, "write")
        conn.channels[1].write(b"disk")
        os.symlink(self.outside, os.path.join(self.work, "guest.qcow2"))
        conn.handle({"op": "commit", "ch": 1})
        self.assertEqual(self.closed(conn)["code"], 1011)
        self.assertEqual(os.listdir(self.work), ["guest.qcow2"])
        self.assertEqual(self.outside_text(), b"secret")

    def test_needs_manage_and_the_guest_ability(self):
        self.put("guest.qcow2")
        for guest, other in (("vms", "containers"), ("containers", "vms")):
            for mode in ("read", "write"):
                for allowed in ({guest: True}, {"manage": True, other: True}, {"manage": True, "files": True, "backup": True}):
                    conn = self.connect(allowed)
                    self.assertEqual(self.open(conn, mode, guest=guest)["op"], "closed")
                    self.assertEqual(conn.channels, {})
                conn = self.connect({"manage": True, guest: True})
                self.assertEqual(self.open(conn, mode, guest=guest)["op"], "file")
        for guest in (None, "files", "manage", ["vms"]):
            conn = self.connect({name: True for name in agent.ABILITY_NAMES})
            self.assertEqual(self.open(conn, "read", guest=guest)["op"], "closed")

    def test_keeps_the_scratch_path_rules(self):
        os.mkdir(self.work, 0o700)
        os.symlink(self.outside, os.path.join(self.work, "soft"))
        os.link(self.outside, os.path.join(self.work, "hard"))
        hidden = os.path.join(self.base, ".hidden")
        os.mkdir(hidden)
        bad = [{"name": "soft"}, {"name": "hard"}, {"name": "../outside"}, {"name": ".x"}, {"folder": "/etc"}, {"folder": hidden}, {"folder": os.path.join(self.base, "missing")}]
        for mode in ("read", "write"):
            for extra in bad:
                conn = self.connect()
                reply = self.open(conn, mode, **extra)
                self.assertEqual((reply["op"], reply.get("code")), ("closed", 1011), extra)
                self.assertNotIn("backup", reply["reason"])
        self.assertEqual(sorted(os.listdir(self.work)), ["hard", "soft"])
        self.assertEqual(os.listdir(hidden), [])
        self.assertEqual(self.outside_text(), b"secret")

    def test_reading_creates_nothing_and_bad_requests_are_refused(self):
        for mode, extra in (("read", {}), ("write", {"size": -1}), ("write", {"size": "4"}), ("append", {})):
            conn = self.connect()
            reply = self.open(conn, mode, **extra)
            self.assertEqual(reply["op"], "closed")
            self.assertNotEqual(reply["reason"], "That backup isn’t valid")
        self.assertEqual(os.listdir(self.folder), [])

    def test_channels_release_their_descriptors(self):
        self.put("guest.qcow2")
        os.symlink(self.outside, os.path.join(self.work, "soft"))
        fds = "/proc/self/fd"
        if not os.path.isdir(fds):
            self.skipTest("needs /proc")
        before = len(os.listdir(fds))
        for mode in ("read", "write"):
            self.open(self.connect(), mode, name="soft")
        conn = self.connect()
        self.open(conn, "read")
        self.closed(conn)
        conn = self.connect()
        self.open(conn, "write")
        conn.channels[1].write(b"disk")
        conn.handle({"op": "commit", "ch": 1})
        self.closed(conn)
        conn = self.connect()
        self.open(conn, "write")
        conn.handle({"op": "close", "ch": 1})
        self.assertEqual(len(os.listdir(fds)), before)


class ScratchChannelFallbackTests(ScratchChannelTests):
    def setUp(self):
        super().setUp()
        patcher = mock.patch.object(agent, "_SCRATCH_DIR_FD", False)
        patcher.start()
        self.addCleanup(patcher.stop)
