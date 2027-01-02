import errno
import hashlib
import importlib.util
import json
import os
import stat
import struct
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

import agent

_spec = importlib.util.spec_from_file_location("vm_helper_direct", os.path.join(os.path.dirname(os.path.abspath(__file__)), "vm-helper.py"))
helper = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(helper)

GUEST = "abcd1234"


def qcow(version=3, backing=0, snapshots=0, features=0, crypt=0, body=b"disk"):
    head = bytearray(512)
    head[0:4] = b"QFI\xfb"
    struct.pack_into(">IQIIQII", head, 4, version, 512 if backing else 0, backing, 16, 1 << 30, crypt, 1)
    struct.pack_into(">I", head, 60, snapshots)
    if version == 3:
        struct.pack_into(">Q", head, 72, features)
        struct.pack_into(">I", head, 100, 104)
    return bytes(head) + body


def listing(state="shut off"):
    return " Id   Name   State\n------------\n -    omarchy-%s   %s\n" % (GUEST, state)


class Case(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = os.path.realpath(tmp.name)
        self.data = os.path.join(self.root, "data")
        self.guest = os.path.join(self.data, "vms", GUEST)
        self.staged = os.path.join(self.data, "vms", "backups", "scratch-1")
        os.makedirs(self.staged)
        self.state = "shut off"
        self.info = {"format": "qcow2", "virtual-size": 1 << 30, "format-specific": {"type": "qcow2", "data": {"corrupt": False}}}
        self.log = []

    def run_cmd(self, cmd, args, input=None):
        self.log.append([cmd, *args])
        if cmd == "virsh" and "list" in args:
            return listing(self.state)
        if cmd == "qemu-img" and args[0] == "info":
            if isinstance(self.info, Exception):
                raise self.info
            return json.dumps(self.info)
        if cmd == "qemu-img" and args[0] == "convert":
            self.put(args[-1], b"converted")
        return ""

    def put(self, path, body):
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as fh:
            fh.write(body)
        return path

    def read(self, path):
        with open(path, "rb") as fh:
            return fh.read()

    def call(self, verb, args, body):
        return helper.handle(verb, args, stdin=json.dumps(body), run=self.run_cmd, data_dir=self.data, uid=1000)

    def converted(self):
        return [row for row in self.log if row[:2] == ["qemu-img", "convert"]]


class AdoptTests(Case):
    def adopt(self, **extra):
        return self.call("backup-import", [GUEST], dict({"backupId": "scratch-1", "disks": ["disk0"], "adopt": True}, **extra))

    def test_adopt_renames_the_staged_disk_into_place(self):
        for version in (2, 3):
            body = qcow(version=version)
            src = self.put(os.path.join(self.staged, "disk0.qcow2"), body)
            inode = os.stat(src).st_ino
            self.assertEqual(self.adopt(), "ok")
            dest = os.path.join(self.guest, "disk.qcow2")
            self.assertEqual(self.read(dest), body)
            self.assertEqual(os.stat(dest).st_ino, inode)
            self.assertFalse(os.path.exists(src))
            self.assertEqual(os.listdir(self.guest), ["disk.qcow2"])
        self.assertEqual(self.converted(), [])

    def test_adopt_refuses_anything_but_a_standalone_qcow2(self):
        bad = {
            "raw": b"\0" * 600,
            "short": b"QFI\xfb\0\0\0\3",
            "version": qcow(version=1),
            "backing": qcow(backing=8),
            "external": qcow(features=4),
            "corrupt": qcow(features=2),
            "encrypted": qcow(crypt=2),
        }
        for label, body in bad.items():
            src = self.put(os.path.join(self.staged, "disk0.qcow2"), body)
            with self.assertRaises(helper.HelperError, msg=label) as caught:
                self.adopt()
            self.assertNotIn("Unexpected field", str(caught.exception))
            self.assertTrue(os.path.exists(src))
            self.assertFalse(os.path.exists(os.path.join(self.guest, "disk.qcow2")))

    def test_adopt_trusts_qemu_img_too(self):
        self.put(os.path.join(self.staged, "disk0.qcow2"), qcow())
        for info in ({"format": "raw"}, {"format": "qcow2", "backing-filename": "/etc/shadow"}, {"format": "qcow2", "format-specific": {"data": {"data-file": "/x"}}}, helper.HelperError("qemu-img: bad")):
            self.info = info
            with self.assertRaises(helper.HelperError):
                self.adopt()
        self.assertFalse(os.path.exists(os.path.join(self.guest, "disk.qcow2")))

    def test_adopt_checks_every_disk_before_moving_one(self):
        src = self.put(os.path.join(self.staged, "disk0.qcow2"), qcow())
        self.put(os.path.join(self.staged, "disk1.qcow2"), b"raw")
        with self.assertRaises(helper.HelperError):
            self.adopt(disks=["disk0", "disk1"])
        self.assertTrue(os.path.exists(src))

    def test_adopt_refuses_links_and_odd_values(self):
        self.put(os.path.join(self.staged, "disk0.qcow2"), qcow())
        with self.assertRaises(helper.HelperError):
            self.adopt(adopt="yes")
        outside = self.put(os.path.join(self.root, "outside"), b"keep")
        os.makedirs(self.guest, exist_ok=True)
        os.symlink(outside, os.path.join(self.guest, "disk.qcow2"))
        with self.assertRaises(helper.HelperError):
            self.adopt()
        self.assertEqual(self.read(outside), b"keep")

    def test_import_without_adopt_still_converts(self):
        self.put(os.path.join(self.staged, "disk0.qcow2"), b"anything")
        self.assertEqual(self.call("backup-import", [GUEST], {"backupId": "scratch-1", "disks": ["disk0"]}), "ok")
        self.assertEqual(self.adopt(adopt=False), "ok")
        self.assertEqual(len(self.converted()), 2)

    def test_import_places_a_staged_seed(self):
        self.put(os.path.join(self.staged, "disk0.qcow2"), qcow())
        self.put(os.path.join(self.staged, "seed.iso"), b"seed")
        self.call("backup-import", [GUEST], {"backupId": "scratch-1", "disks": ["disk0"]})
        self.assertEqual(self.read(os.path.join(self.guest, "seed.iso")), b"seed")


class GuestFilesTests(Case):
    def files(self, **extra):
        body = dict({"disks": [{"id": "disk0", "file": "disk.qcow2"}]}, **extra)
        return json.loads(self.call("guest-files", [GUEST], body))

    def setUp(self):
        super().setUp()
        self.body = qcow(body=os.urandom(4096))
        self.disk = self.put(os.path.join(self.guest, "disk.qcow2"), self.body)

    def test_lists_the_disks_without_copying_them(self):
        found = self.files()
        self.assertTrue(found["ready"])
        self.assertEqual([(f["name"], f["file"], f["size"]) for f in found["files"]], [("disk0.qcow2", "disk.qcow2", len(self.body))])
        self.assertNotIn("sha256", found["files"][0])
        self.assertEqual(self.converted(), [])
        self.assertEqual(sorted(os.listdir(os.path.join(self.data, "vms"))), [GUEST, "backups"])
        info = [row for row in self.log if row[:2] == ["qemu-img", "info"]][0]
        self.assertNotIn("-U", info)

    def test_hashes_on_request_and_adds_the_seed(self):
        self.assertEqual(len(self.files(seed=True)["files"]), 1)
        self.put(os.path.join(self.guest, "seed.iso"), b"seed")
        self.assertEqual(len(self.files()["files"]), 1)
        found = self.files(seed=True, hash=True)["files"]
        self.assertEqual([f["name"] for f in found], ["disk0.qcow2", "seed.iso"])
        self.assertEqual(found[0]["sha256"], hashlib.sha256(self.body).hexdigest())
        self.assertEqual(found[1]["sha256"], hashlib.sha256(b"seed").hexdigest())

    def test_the_stamp_changes_when_a_disk_is_rewritten(self):
        first = self.files()["files"][0]["stamp"]
        self.assertIsInstance(first, str)
        self.assertEqual(self.files(hash=True)["files"][0]["stamp"], first)
        self.put(self.disk, self.body)
        os.utime(self.disk, ns=(1_700_000_000_000_000_001, 1_700_000_000_000_000_001))
        second = self.files()["files"][0]["stamp"]
        self.assertNotEqual(second, first)
        self.assertIn("1700000000000000001", second)
        spare = self.put(self.disk + ".new", self.body)
        os.replace(spare, self.disk)
        self.assertNotEqual(self.files()["files"][0]["stamp"], second)

    def test_a_guest_that_is_not_stopped_is_not_ready(self):
        for state in ("running", "paused", "in shutdown"):
            self.state = state
            self.assertFalse(self.files()["ready"])

    def test_only_plain_disks_are_ready(self):
        for body in (b"raw" * 300, qcow(backing=4), qcow(snapshots=1), qcow(features=4), qcow(features=1), qcow(crypt=1)):
            self.put(self.disk, body)
            self.assertFalse(self.files()["ready"])
        self.put(self.disk, self.body)
        for info in ({"format": "qcow2", "snapshots": [{"id": "1"}]}, {"format": "qcow2", "backing-filename": "x"}, helper.HelperError("qemu-img: Failed to get shared \"write\" lock")):
            self.info = info
            self.assertFalse(self.files()["ready"])

    def test_missing_and_linked_disks_are_not_ready(self):
        self.assertFalse(self.files(disks=[{"id": "disk1", "file": "disk1.qcow2"}])["ready"])
        os.symlink(self.disk, os.path.join(self.guest, "link.qcow2"))
        self.assertFalse(self.files(disks=[{"id": "disk1", "file": "link.qcow2"}])["ready"])

    def test_bad_requests_are_refused(self):
        for extra in ({"disks": []}, {"disks": [{"id": "../x", "file": "disk.qcow2"}]}, {"disks": [{"id": "disk0", "file": "../disk.qcow2"}]}, {"hash": 1}, {"other": True}):
            with self.assertRaises(helper.HelperError):
                self.files(**extra)

    def test_the_agent_forwards_the_action(self):
        seen = []

        def spawn(argv, stdin=None):
            seen.append((argv[2:], json.loads(stdin)))
            return "", "{}"

        agent.vm_call("vm-guest-files", {"guestId": GUEST, "disks": []}, allowed={"vms": True}, spawn=spawn)
        agent.vm_call("vm-backup-import", {"guestId": GUEST, "backupId": "b", "disks": ["disk0"], "adopt": True}, allowed={"vms": True}, spawn=spawn)
        self.assertEqual(seen[0], (["guest-files", GUEST], {"disks": []}))
        self.assertIs(seen[1][1]["adopt"], True)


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


class GuestChannelTests(Case):
    def setUp(self):
        super().setUp()
        patcher = mock.patch.object(agent, "DATA_DIR", self.data)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.body = qcow(body=os.urandom(300 * 1024))
        self.disk = self.put(os.path.join(self.guest, "disk.qcow2"), self.body)
        self.outside = self.put(os.path.join(self.root, "outside.qcow2"), qcow(body=b"secret"))

    def connect(self, allowed=None):
        conn = agent.Connection.__new__(agent.Connection)
        conn.allowed = {"vms": True} if allowed is None else allowed
        conn.channels = {}
        conn.ws = FakeWs()
        conn.sent = []
        conn.send = conn.sent.append
        self.addCleanup(lambda: [ch.close() for ch in list(conn.channels.values())])
        return conn

    def open(self, conn, **extra):
        conn.handle(dict({"op": "open", "ch": 1, "kind": "backup", "mode": "read", "store": "guest", "guestId": GUEST, "name": "disk.qcow2", "chunk": 256 * 1024, "window": 32}, **extra))
        return conn.sent[0]

    def closed(self, conn):
        return wait_for(lambda: next((m for m in conn.sent if m["op"] == "closed"), None))

    def refused(self, allowed=None, **extra):
        conn = self.connect(allowed)
        reply = self.open(conn, **extra)
        self.assertEqual((reply["op"], reply.get("code")), ("closed", 1011), extra)
        self.assertEqual(conn.channels, {})
        return reply["reason"]

    def test_streams_a_disk_and_a_seed(self):
        self.put(os.path.join(self.guest, "seed.iso"), b"seed")
        for name, body in (("disk.qcow2", self.body), ("seed.iso", b"seed")):
            conn = self.connect()
            self.assertEqual(self.open(conn, name=name)["size"], len(body))
            self.assertEqual(self.closed(conn)["code"], 1000)
            self.assertEqual(b"".join(frame[4:] for frame in conn.ws.binary), body)

    def test_needs_the_vms_ability(self):
        self.refused({"manage": True, "files": True, "backup": True, "containers": True})

    def test_is_read_only(self):
        for mode in ("write", "append", None):
            self.assertNotEqual(self.refused(mode=mode, size=4), "That backup isn’t valid")
        self.assertEqual(self.read(self.disk), self.body)

    def test_stays_inside_the_guest_folder(self):
        self.put(os.path.join(self.guest, "domain.xml"), b"<x/>")
        os.symlink(self.outside, os.path.join(self.guest, "soft.qcow2"))
        os.link(self.outside, os.path.join(self.guest, "hard.qcow2"))
        os.mkdir(os.path.join(self.guest, "dir.qcow2"))
        other = os.path.join(self.root, "other")
        self.put(os.path.join(other, "disk.qcow2"), qcow())
        os.symlink(other, os.path.join(self.data, "vms", "bbbb2222"))
        bad = [{"name": n} for n in ("domain.xml", "../abcd1234/disk.qcow2", "/etc/passwd", ".qcow2", "soft.qcow2", "hard.qcow2", "dir.qcow2", "gone.qcow2", None)]
        bad += [{"guestId": g} for g in ("backups", "..", "bbbb2222", "cccc3333", None)]
        for extra in bad:
            reason = self.refused(**extra)
            self.assertNotIn("backup", reason)
            self.assertNotIn("doesn’t allow virtual machines", reason)

    def test_refuses_a_disk_that_is_not_plain(self):
        self.put(self.disk, qcow(backing=5))
        self.refused()

    def hold_writer(self):
        code = "import fcntl,sys,time\nf=open(sys.argv[1],'r+b')\nfcntl.lockf(f,fcntl.LOCK_SH,1,101)\nprint('held',flush=True)\ntime.sleep(30)\n"
        child = subprocess.Popen([sys.executable, "-c", code, self.disk], stdout=subprocess.PIPE)
        self.addCleanup(child.wait)
        self.addCleanup(child.stdout.close)
        self.addCleanup(child.kill)
        self.assertEqual(child.stdout.readline().strip(), b"held")

    def test_refuses_a_disk_a_running_guest_writes(self):
        self.hold_writer()
        self.refused()

    def test_a_disk_changed_while_read_fails_the_stream(self):
        conn = self.connect()
        self.open(conn, chunk=64 * 1024, window=1)
        wait_for(lambda: conn.ws.binary)
        with open(self.disk, "r+b") as fh:
            fh.seek(1000)
            fh.write(b"changed")
        os.utime(self.disk, (1, 1))
        conn.channels[1].window = 32
        conn.channels[1].ack(1)
        self.assertEqual(self.closed(conn)["code"], 1011)


class ScratchFlushTests(Case):
    def test_a_verified_scratch_copy_is_flushed_to_disk(self):
        folder = os.path.join(self.root, "chosen")
        self.put(os.path.join(folder, "modc-scratch", "held.qcow2"), b"held")
        synced = []
        real = os.fsync

        def fsync(fd):
            synced.append(stat.S_ISDIR(os.fstat(fd).st_mode))
            real(fd)

        with mock.patch.object(agent, "DATA_DIR", self.data), mock.patch.object(agent.os, "fsync", fsync):
            found = agent.scratch_hash({"folder": folder, "name": "held.qcow2"})
        self.assertEqual(found, {"sha256": hashlib.sha256(b"held").hexdigest(), "flushed": True})
        self.assertEqual(sorted(synced), [False, True, True])

    def test_only_an_unsupported_folder_flush_is_ignored(self):
        folder = os.path.join(self.root, "chosen")
        self.put(os.path.join(folder, "modc-scratch", "held.qcow2"), b"held")

        def failing(code):
            def fsync(fd):
                if stat.S_ISDIR(os.fstat(fd).st_mode):
                    raise OSError(code, os.strerror(code))
            return fsync

        args = {"folder": folder, "name": "held.qcow2"}
        with mock.patch.object(agent, "DATA_DIR", self.data):
            for code in (errno.EINVAL, errno.ENOTSUP):
                with mock.patch.object(agent.os, "fsync", failing(code)):
                    self.assertIs(agent.scratch_hash(args)["flushed"], True)
            with mock.patch.object(agent.os, "fsync", failing(errno.EIO)):
                with self.assertRaises(OSError):
                    agent.scratch_hash(args)

    def test_the_folder_holding_modc_scratch_is_flushed_too(self):
        folder = os.path.join(self.root, "chosen")
        self.put(os.path.join(folder, "modc-scratch", "held.qcow2"), b"held")
        args = {"folder": folder, "name": "held.qcow2"}
        synced = []

        def flushing(code=None):
            def fsync(fd):
                if os.path.samestat(os.fstat(fd), os.stat(folder)):
                    synced.append(fd)
                    if code:
                        raise OSError(code, os.strerror(code))
            return fsync

        with mock.patch.object(agent, "DATA_DIR", self.data):
            with mock.patch.object(agent.os, "fsync", flushing()):
                self.assertIs(agent.scratch_hash(args)["flushed"], True)
            self.assertEqual(len(synced), 1)
            for code in (errno.EINVAL, errno.ENOTSUP):
                with mock.patch.object(agent.os, "fsync", flushing(code)):
                    self.assertIs(agent.scratch_hash(args)["flushed"], True)
            for code in (errno.EIO, errno.EACCES):
                with mock.patch.object(agent.os, "fsync", flushing(code)):
                    with self.assertRaises(OSError):
                        agent.scratch_hash(args)


if __name__ == "__main__":
    unittest.main()
