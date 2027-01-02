import json
import os
import subprocess
import tempfile
import unittest
from unittest import mock

import agent


class AppMoveSize(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = os.path.realpath(tmp.name)
        self.apps = os.path.join(self.root, "apps")
        self.app = os.path.join(self.apps, "notes")
        self.volume = os.path.join(self.root, "volume")
        os.makedirs(self.app)
        os.makedirs(self.volume)
        self.compose = "services:\n  web:\n    volumes:\n      - pgdata:/data\n      - gone:/gone\n"
        with open(os.path.join(self.app, "compose.yml"), "w", encoding="utf-8") as fh:
            fh.write(self.compose)
        with open(os.path.join(self.volume, "data"), "w", encoding="utf-8") as fh:
            fh.write("x" * 100)
        patch = mock.patch.object(agent, "_apps_root", return_value=self.apps)
        patch.start()
        self.addCleanup(patch.stop)
        self.calls = []

    def sources(self, du, measure=True, uid=1000):
        def run(cmd, **kw):
            self.calls.append(cmd)
            if cmd[:3] == ["podman", "volume", "ls"]:
                return json.dumps([{"Name": "omarchy-notes_pgdata", "Mountpoint": self.volume}, {"Name": "other", "Mountpoint": "/other"}])
            if isinstance(du, Exception):
                raise du
            return du

        args = {"appId": "notes", **({"measure": True} if measure else {})}
        with mock.patch.object(agent, "run", run), mock.patch.object(agent.shutil, "which", return_value="/usr/bin/podman"), \
                mock.patch.object(agent, "IS_MAC", False), mock.patch.object(agent, "IS_WINDOWS", False), mock.patch.object(agent.os, "getuid", return_value=uid, create=True):
            return agent.app_move_sources(args, home=self.root)

    def test_size_is_measured_only_when_asked(self):
        self.assertNotIn("bytes", self.sources("", measure=False))
        self.assertEqual(self.calls, [])

    def test_size_covers_the_app_folder_and_its_volumes(self):
        body = self.sources(f"8\t{self.app}\n20\t{self.volume}\n")
        self.assertEqual(body["bytes"], 28 * 1024)
        self.assertEqual(self.calls[-1], ["podman", "unshare", "du", "-sk", self.app, self.volume])
        self.sources(f"8\t{self.app}\n", uid=0)
        self.assertEqual(self.calls[-1], ["du", "-sk", self.app, self.volume])

    def test_a_failed_measure_falls_back_to_walking_the_folders(self):
        self.assertEqual(self.sources(RuntimeError("du failed"))["bytes"], len(self.compose) + 100)

    def test_a_measure_that_takes_too_long_is_unknown(self):
        self.assertEqual(self.sources(subprocess.TimeoutExpired("du", 30))["bytes"], 0)
