import os
import shutil
import tempfile
import threading
import time
import unittest
from collections import namedtuple
from unittest import mock

import agent

Stat = namedtuple("Stat", "f_blocks f_frsize f_bfree f_bavail")
Usage = namedtuple("Usage", "total used free")
FACTS_TIMEOUT = getattr(agent, "_FACTS_TIMEOUT", 0)


def dispatch(allowed, args=None):
    conn = agent.Connection.__new__(agent.Connection)
    conn.allowed = allowed
    conn.cfg = {}
    sent = []
    conn.send = sent.append
    conn.call({"id": 1, "name": "resource-facts", "args": args or {}})
    return sent[0]


class ResourceFacts(unittest.TestCase):
    def setUp(self):
        self.base = os.path.realpath(tempfile.mkdtemp(prefix="modc-facts-test-"))
        self.addCleanup(shutil.rmtree, self.base, True)
        self.home = self.folder("home")
        self.data = self.folder("home/.local/share/omarchy-connector")
        self.vms = self.folder("home/.local/share/omarchy-connector/vms")
        self.incus = self.folder("incus")
        self.pool = self.folder("incus/storage-pools/default")
        self.podman = self.folder("home/.local/share/containers/storage")
        self.scratch = self.folder("scratch")
        self.mounts = "\n".join([
            "/dev/root / ext4 rw 0 0",
            f"tank/vm {self.vms} zfs rw 0 0",
            f"/dev/loop3 {self.pool} btrfs rw 0 0",
            f"/dev/apps {self.podman} ext4 rw 0 0",
            f"/dev/scratch {self.scratch} ext4 rw 0 0",
        ])
        self.sizes = {"/": 100, self.vms: 200, self.pool: 300, self.podman: 400, self.scratch: 500}
        self.stuck = {}
        self.tools = {"podman"}
        self.patch(mock.patch.dict(os.environ, {"HOME": self.home, "INCUS_DIR": self.incus, "XDG_DATA_HOME": os.path.join(self.home, ".local/share"), "XDG_CONFIG_HOME": os.path.join(self.home, ".config")}))
        self.patch(mock.patch.object(agent, "DATA_DIR", self.data))
        self.patch(mock.patch.object(agent, "CONFIG_DIR", os.path.join(self.home, ".config/omarchy-connector")))
        self.patch(mock.patch.object(agent, "read", lambda path, default="": self.mounts if path == "/proc/mounts" else default))
        self.patch(mock.patch.object(agent, "meminfo", lambda: ({"total": 1000, "used": 400}, {"total": 0, "used": 0})))
        self.patch(mock.patch("shutil.which", lambda name, *a, **k: f"/usr/bin/{name}" if name in self.tools else None))
        self.patch(mock.patch("os.statvfs", self.statvfs))
        self.patch(mock.patch.object(agent, "_STAT_TIMEOUT", 0.2))
        self.patch(mock.patch.object(agent, "_FACTS_TIMEOUT", 0.2))

    def patch(self, patcher):
        patcher.start()
        self.addCleanup(patcher.stop)

    def folder(self, name):
        path = os.path.join(self.base, name)
        os.makedirs(path, exist_ok=True)
        return path

    def statvfs(self, path):
        best = "/"
        for mount in self.sizes:
            if (path == mount or path.startswith(mount + "/")) and len(mount) > len(best):
                best = mount
        if best in self.stuck:
            self.stuck[best].wait(5)
        return Stat(self.sizes[best], 10, 60, 50)

    def reading(self, blocks, pool):
        return {"capacity": blocks * 10, "free": 500, "pool": pool}

    def test_reads_fresh_facts_without_manage(self):
        answer = dispatch({})
        self.assertTrue(answer["ok"], answer)
        self.assertEqual(answer["data"], {
            "memory": {"capacity": 1000, "free": 600},
            "disk": self.reading(100, "/dev/root"),
            "roles": {
                "vms": self.reading(200, "tank"),
                "containers": self.reading(300, "/dev/loop3"),
                "apps": self.reading(400, "/dev/apps"),
            },
        })
        self.sizes["/"] = 120
        self.assertEqual(dispatch({})["data"]["disk"]["capacity"], 1200)

    def test_a_folder_not_made_yet_reads_its_parent_and_is_not_created(self):
        os.rmdir(self.vms)
        self.mounts = f"/dev/root / ext4 rw 0 0\n/dev/home {self.home} ext4 rw 0 0"
        self.sizes = {"/": 100, self.home: 250}
        self.assertEqual(dispatch({})["data"]["roles"]["vms"], self.reading(250, "/dev/home"))
        self.assertFalse(os.path.exists(self.vms))

    def test_roles_that_cannot_be_located_are_left_out(self):
        shutil.rmtree(self.incus)
        self.mounts = "/dev/root / ext4 rw 0 0"
        self.tools = set()
        self.assertEqual(list(dispatch({})["data"]["roles"]), ["vms"])

    def test_a_mounted_pool_with_another_name_is_found(self):
        os.rmdir(self.pool)
        other = self.folder("incus/storage-pools/fast")
        self.mounts = f"/dev/root / ext4 rw 0 0\nfast {other} zfs rw 0 0"
        self.sizes = {"/": 100, other: 350}
        self.assertEqual(dispatch({})["data"]["roles"]["containers"], self.reading(350, "fast"))

    def test_default_disk_matches_the_metrics_choice(self):
        sysroot = self.folder("sysroot")
        self.mounts = f"composefs / overlay ro,lowerdir=/l 0 0\n/dev/sda3 {sysroot} xfs rw 0 0"
        self.sizes = {"/": 100, sysroot: 700}
        self.assertEqual(dispatch({})["data"]["disk"], self.reading(700, "/dev/sda3"))
        self.mounts = "overlay / overlay rw,lowerdir=/l,upperdir=/u 0 0"
        self.sizes = {"/": 100}
        self.assertEqual(dispatch({})["data"]["disk"], self.reading(100, "overlay:/"))

    def test_pool_falls_back_to_the_device_number(self):
        self.mounts = ""
        self.assertEqual(dispatch({})["data"]["disk"]["pool"], str(os.stat("/").st_dev))

    def test_a_stuck_disk_is_bounded(self):
        gate = self.stuck[self.pool] = threading.Event()
        self.addCleanup(gate.set)
        started = time.monotonic()
        data = dispatch({})["data"]
        self.assertLess(time.monotonic() - started, 3)
        self.assertIsNone(data["roles"]["containers"])
        self.assertEqual(data["slow"], ["containers"])
        self.assertEqual(data["roles"]["vms"], self.reading(200, "tank"))
        self.assertIsNone(dispatch({})["data"]["roles"]["containers"])
        gate.set()
        del self.stuck[self.pool]
        end = time.monotonic() + 3
        while dispatch({})["data"]["roles"]["containers"] is None and time.monotonic() < end:
            time.sleep(0.02)
        self.assertEqual(dispatch({})["data"]["roles"]["containers"], self.reading(300, "/dev/loop3"))

    def test_overlapping_reads_both_answer(self):
        answers = []
        threads = [threading.Thread(target=lambda: answers.append(dispatch({}))) for _ in range(4)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        for answer in answers:
            self.assertEqual(answer["data"]["disk"], self.reading(100, "/dev/root"))

    def test_folder_reading_needs_a_guest_ability(self):
        args = {"folder": self.scratch}
        self.assertFalse(dispatch({"manage": True}, args)["ok"])
        for guest in ("vms", "containers"):
            self.assertEqual(dispatch({guest: True}, args)["data"], {"disk": self.reading(500, "/dev/scratch")})
        self.assertFalse(dispatch({"vms": True}, dict(args, guest="containers"))["ok"])
        self.assertTrue(dispatch({"vms": True}, dict(args, guest="vms"))["ok"])
        self.assertFalse(os.path.exists(os.path.join(self.scratch, "modc-scratch")))

    def test_folder_reading_follows_scratch_path_rules(self):
        link = os.path.join(self.base, "link")
        os.symlink("/etc", link)
        self.assertTrue(dispatch({"vms": True}, {"folder": self.scratch})["ok"])
        for folder in ("/etc", "relative", self.data, link, os.path.join(self.base, "gone"), self.scratch + "/../scratch", 7):
            self.assertFalse(dispatch({"vms": True}, {"folder": folder})["ok"], folder)

    def test_a_stuck_folder_is_bounded(self):
        gate = self.stuck[self.scratch] = threading.Event()
        self.addCleanup(gate.set)
        started = time.monotonic()
        self.assertEqual(dispatch({"vms": True}, {"folder": self.scratch})["data"], {"disk": None, "slow": ["disk"]})
        self.assertLess(time.monotonic() - started, 3)

    def test_facts_wait_longer_than_metrics(self):
        self.assertGreaterEqual(FACTS_TIMEOUT, 2)
        self.assertLess(FACTS_TIMEOUT, 8)

    def test_a_failed_disk_is_not_slow(self):
        with mock.patch("os.statvfs", side_effect=OSError("gone")):
            data = dispatch({})["data"]
        self.assertIsNone(data["disk"])
        self.assertNotIn("slow", data)

    def test_folder_reading_refuses_an_unsafe_work_folder(self):
        work = os.path.join(self.scratch, "modc-scratch")
        os.symlink(self.home, work)
        self.assertFalse(dispatch({"vms": True}, {"folder": self.scratch})["ok"])
        os.unlink(work)
        os.mkdir(work, 0o700)
        self.assertEqual(dispatch({"vms": True}, {"folder": self.scratch})["data"], {"disk": self.reading(500, "/dev/scratch")})

    def test_metrics_disks_carry_free(self):
        self.assertEqual(agent.disks()[0], {"mount": "/", "total": 1000, "used": 400, "free": 500})
        with mock.patch("shutil.disk_usage", lambda path: Usage(1000, 400, 500)):
            self.assertEqual(agent._mac_disks()[0]["free"], 500)
            with mock.patch("os.path.exists", lambda path: path == "C:\\"):
                self.assertEqual(agent._windows_disks(), [{"mount": "C:", "total": 1000, "used": 400, "free": 500}])
