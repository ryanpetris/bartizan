"""System Monitor helper fixtures, run by the monitor rig."""
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parents[1] / "src/main/remote-helper"))
from helper import system


def write(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(value)


class MonitorTests(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.root = Path(root.name)
        paths = patch.multiple(system, SYS=self.root / "sys", PROC=self.root / "proc", UDEV=self.root / "udev")
        paths.start()
        self.addCleanup(paths.stop)

    def card(self, address, driver):
        device = system.SYS / "bus/pci/devices" / address
        write(device / "class", "0x030000")
        module = system.SYS / "bus/pci/drivers" / driver
        module.mkdir(parents=True, exist_ok=True)
        (device / "driver").symlink_to(module)
        return device

    def test_mixed_devices_and_partial_metrics(self):
        amd = self.card("amd", "amdgpu")
        write(amd / "gpu_busy_percent", "0")
        write(amd / "hwmon/hwmon1/temp1_input", "43000")
        write(amd / "hwmon/hwmon1/temp1_label", "edge")
        write(amd / "hwmon/hwmon1/fan1_input", "")
        card = system.SYS / "class/drm/card3"
        card.mkdir(parents=True)
        (card / "device").symlink_to(amd)
        intel = self.card("intel", "xe")
        write(intel / "tile0/gt0/freq0/act_freq", "900")
        self.card("nvidia", "nvidia")
        with patch.object(system.subprocess, "check_output", return_value="Graphics, 20, 100, 200, 50, [N/A], 1200, 300, [N/A]") as query:
            cards = system.sample()["gpus"]
        self.assertEqual([c["id"] for c in cards], ["amd", "intel", "nvidia"])
        self.assertEqual(cards[0]["busy"], 0)
        self.assertEqual(cards[0]["sensors"], [dict(label="edge", value=43, unit="C")])
        self.assertEqual(cards[1]["sensors"][0]["value"], 900)
        self.assertNotIn("busy", cards[1])
        self.assertEqual(cards[2]["used"], 100 * 1024 * 1024)
        self.assertEqual(len(cards[2]["sensors"]), 3)
        query.assert_called_once()
        with patch.object(system.subprocess, "check_output", side_effect=FileNotFoundError):
            self.assertNotIn("busy", system.sample()["gpus"][2])

    def test_suspended_card_is_listed_without_reading_sensors(self):
        device = self.card("sleeping", "nvidia")
        write(device / "power/runtime_status", "suspended")
        write(device / "hwmon/hwmon0/temp1_input", "50000")
        directory = system.SYS / "class/hwmon"
        directory.mkdir(parents=True)
        (directory / "hwmon0").symlink_to(device / "hwmon/hwmon0")
        (device / "hwmon/hwmon0/device").symlink_to(device)
        with patch.object(system, "sensors") as sensors, patch.object(system, "nvidia") as nvidia:
            self.assertTrue(system.sample()["gpus"][0]["suspended"])
        sensors.assert_not_called()
        nvidia.assert_not_called()

    def test_automatic_power_management_skips_pci_link_queries(self):
        device = self.card("discrete", "nouveau")
        write(device / "power/control", "auto")
        write(device / "power/runtime_status", "active")
        write(device / "current_link_speed", "8 GT/s")
        write(device / "current_link_width", "8")
        with patch.object(system, "text", wraps=system.text) as read:
            self.assertNotIn("link", system.sample()["gpus"][0])
            self.assertFalse(any(call.args[0].name.startswith("current_link") for call in read.call_args_list))
        write(device / "power/control", "on")
        self.assertEqual(system.sample()["gpus"][0]["link"], "8 GT/s x8")

    def test_cpu_guest_time_and_missing_counters(self):
        write(system.PROC / "stat", "cpu 12 1 2 80 5 0 0 0 3 1\ncpu0 5 0 2 30 0")
        write(system.PROC / "meminfo", "MemTotal: 1000 kB\n")
        write(system.PROC / "pressure/cpu", "some avg10=0.12 avg60=0.03 avg300=0.02 total=100")
        result = system.sample()
        self.assertEqual(result["cpus"], {"cpu": [15, 100], "cpu0": [7, 37]})
        self.assertEqual(result["memory"], {"MemTotal": 1024000})
        self.assertEqual(result["pressure"], {"cpu": 0.12})
        self.assertNotIn("uptime", result)

    def test_reopening_during_a_query_stops_the_old_sample(self):
        self.card("first", "nvidia")
        self.card("second", "nvidia")
        queries = []
        finished = threading.Event()
        sampler = system.Sampler()
        self.addCleanup(sampler.configure, False)

        def query(card):
            queries.append((card["id"], threading.current_thread()))
            if len(queries) == 1:
                sampler.configure(False)
                sampler.configure(True)

        def receive(message):
            sampler.configure(False)
            finished.set()

        with patch.object(system, "nvidia", query), patch.object(system, "emit", receive):
            sampler.configure(True)
            self.assertTrue(finished.wait(5))
        self.assertEqual([card for card, _ in queries], ["first", "first", "second"])
        self.assertEqual(len({worker for _, worker in queries}), 1)

    def test_shared_filesystem_capacity_and_read_only_images(self):
        write(system.PROC / "mounts", "/dev/disk / xfs rw\n/dev/disk /home xfs rw\n"
              "/dev/disk /quota xfs rw\n/dev/loop0 /image squashfs ro\n")
        pool = SimpleNamespace(f_blocks=20, f_bfree=5, f_frsize=512)
        quota = SimpleNamespace(f_blocks=10, f_bfree=2, f_frsize=512)
        with patch.object(system.os, "statvfs", side_effect=[pool, pool, quota]):
            self.assertEqual(system.filesystems(), {"/": [15 * 512, 20 * 512], "/quota": [8 * 512, 10 * 512]})

    def test_bridge_retains_physical_uplink(self):
        network = system.SYS / "class/net"
        (network / "uplink/device").mkdir(parents=True)
        for name in ("uplink", "veth"):
            (network / name / "master/bridge").mkdir(parents=True)
        write(system.PROC / "net/dev", "uplink: 20 0 0 0 0 0 0 0 10\nveth: 30 0 0 0 0 0 0 0 15\n")
        self.assertEqual(system.network(), {"uplink": [20, 10]})


if __name__ == "__main__":
    unittest.main()
