"""Read machine-wide Linux counters available to the SSH account."""

import csv
import os
from pathlib import Path
from queue import SimpleQueue
import re
import subprocess
import sys
import threading
import time

from .messages import emit

PROC = Path("/proc")
SYS = Path("/sys")
UDEV = Path("/run/udev/data")


def text(path):
    try:
        return path.read_text(errors="replace").strip()
    except OSError:
        return ""


def number(path):
    try:
        return int(text(path))
    except ValueError:
        return None


def processor():
    counters = {}
    for line in text(PROC / "stat").splitlines():
        fields = line.split()
        if not fields or not fields[0].startswith("cpu"):
            continue
        # Guest time is already included in user and nice time.
        ticks = [int(n) for n in fields[1:9]]
        if len(ticks) >= 4:
            total = sum(ticks)
            counters[fields[0]] = [total - sum(ticks[3:5]), total]
    return counters


def memory():
    fields = {}
    for line in text(PROC / "meminfo").splitlines():
        key, _, value = line.partition(":")
        if key in ("MemTotal", "MemAvailable", "SwapTotal", "SwapFree"):
            fields[key] = int(value.split()[0]) * 1024
    return fields


def pressure():
    values = {}
    for resource in ("cpu", "memory", "io"):
        for line in text(PROC / "pressure" / resource).splitlines():
            if line.startswith("some "):
                values[resource] = float(line.split()[1].split("=")[1])
    return values


def network():
    interfaces = {}
    for line in text(PROC / "net/dev").splitlines():
        name, sep, fields = line.rpartition(":")
        name = name.strip()
        device = SYS / "class/net" / name
        if not sep or name == "lo" or text(device / "operstate") == "down":
            continue
        if (device / "master/bridge").exists() and not (device / "device").exists():
            continue
        values = fields.split()
        interfaces[name] = [int(values[0]), int(values[8])]
    return interfaces


def disks():
    counters = {}
    for line in text(PROC / "diskstats").splitlines():
        fields = line.split()
        name = fields[2]
        if (SYS / "block" / name / "device").exists():
            # diskstats reports sectors in units of 512 bytes even on 4K drives.
            counters[name] = [int(fields[5]) * 512, int(fields[9]) * 512]
    return counters


def filesystems():
    result = {}
    seen = set()
    for line in text(PROC / "mounts").splitlines():
        source, mount, kind = line.split()[:3]
        if not source.startswith("/dev/") and kind not in ("zfs", "overlay"):
            continue
        if kind == "squashfs" or (kind == "overlay" and mount != "/"):
            continue
        mount = re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), mount)
        try:
            fs = os.statvfs(mount)
        except OSError:
            continue
        capacity = fs.f_blocks * fs.f_frsize
        if capacity and (source, capacity) not in seen:
            seen.add((source, capacity))
            result[mount] = [capacity - fs.f_bfree * fs.f_frsize, capacity]
    return result


def sensors(directory):
    readings = []
    units = {"temp": (1000, "C"), "power": (1000000, "W"), "fan": (1, "RPM"),
             "freq": (1000000, "MHz"), "in": (1000, "V")}
    for path in sorted(directory.glob("*_*")):
        match = re.fullmatch(r"(temp|power|fan|freq|in)(\d+)_(input|average)", path.name)
        if not match:
            continue
        kind, index, measure = match.groups()
        if measure == "average" and (directory / (kind + index + "_input")).exists():
            continue
        value = number(path)
        if value is None:
            continue
        divisor, unit = units[kind]
        label = text(directory / (kind + index + "_label")) or kind + index
        readings.append(dict(label=label, value=value / divisor, unit=unit))
    return readings


def model(device, sleeping):
    for line in text(UDEV / ("+pci:" + device.name)).splitlines():
        if line.startswith("E:ID_MODEL_FROM_DATABASE="):
            return line.partition("=")[2]
    return "" if sleeping else text(device / "product_name")


def nvidia(gpu):
    fields = "name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,clocks.gr,clocks.mem,fan.speed"
    try:
        output = subprocess.check_output(
            ["nvidia-smi", "-i", gpu["id"], "--query-gpu=" + fields, "--format=csv,noheader,nounits"],
            stderr=subprocess.DEVNULL, text=True)
        row = next(csv.reader(output.splitlines(), skipinitialspace=True))
    except (OSError, subprocess.SubprocessError, StopIteration, csv.Error, UnicodeError):
        return
    if len(row) != len(fields.split(",")):
        return
    gpu["name"] = row[0]
    for key, value in zip(("busy", "used", "total"), row[1:4]):
        if value.isdecimal():
            gpu[key] = int(value) * (1 if key == "busy" else 1024 * 1024)
    labels = (("GPU", "C"), ("Power", "W"), ("Graphics", "MHz"), ("Memory", "MHz"), ("Fan", "%"))
    for value, (label, unit) in zip(row[4:], labels):
        try:
            gpu["sensors"].append(dict(label=label, value=float(value), unit=unit))
        except ValueError:
            continue


def devices():
    devices = {p.resolve() for p in (SYS / "bus/pci/devices").glob("*") if text(p / "class").startswith("0x03")}
    for card in (SYS / "class/drm").glob("card*"):
        if card.name[4:].isdecimal() and (card / "device").exists():
            devices.add((card / "device").resolve())
    return sorted(devices)


def graphics(devices, stop):
    cards = []
    for device in devices:
        if stop and stop.is_set():
            break
        vendor = text(device / "vendor")
        brand = {"0x1002": "AMD", "0x8086": "Intel", "0x10de": "NVIDIA"}.get(vendor, "GPU")
        driver = (device / "driver").resolve().name if (device / "driver").exists() else ""
        status = text(device / "power/runtime_status")
        sleeping = status in ("suspended", "suspending", "resuming")
        gpu = dict(id=device.name, driver=driver, suspended=sleeping, sensors=[])
        cards.append(gpu)
        gpu["name"] = model(device, sleeping) or f"{brand} {text(device / 'device') or device.name}"
        if sleeping:
            continue
        for field, name in (("busy", "gpu_busy_percent"), ("memoryBusy", "mem_busy_percent"),
                            ("used", "mem_info_vram_used"), ("total", "mem_info_vram_total"),
                            ("gttUsed", "mem_info_gtt_used"), ("gttTotal", "mem_info_gtt_total")):
            value = number(device / name)
            if value is not None:
                gpu[field] = value
        # Reading PCI configuration resets the runtime autosuspend timer.
        if text(device / "power/control") != "auto":
            speed, width = text(device / "current_link_speed"), number(device / "current_link_width")
            if speed and width and not speed.startswith("Unknown"):
                gpu["link"] = f"{speed} x{width}"
        for directory in device.glob("hwmon/hwmon*"):
            gpu["sensors"].extend(sensors(directory))
        if driver == "nvidia" and not (stop and stop.is_set()):
            nvidia(gpu)
        if driver in ("i915", "xe"):
            clocks = list(device.glob("tile*/gt*/freq0/act_freq")) if driver == "xe" else list(device.glob("drm/card*/gt/gt*/rps_act_freq_mhz"))
            if not clocks and driver == "i915":
                clocks = list(device.glob("drm/card*/gt_act_freq_mhz"))
            for clock in sorted(clocks):
                value = number(clock)
                if value is not None:
                    label = clock.parent.parent.name if driver == "xe" else clock.parent.name
                    gpu["sensors"].append(dict(label=label, value=value, unit="MHz"))
    return cards


def hardware(cards):
    result = {}
    for directory in sorted((SYS / "class/hwmon").glob("hwmon*")):
        device = (directory / "device").resolve()
        if any(card == device or card in device.parents for card in cards):
            continue
        if text(device / "power/runtime_status") == "suspended":
            continue
        readings = sensors(directory)
        if readings:
            name = text(directory / "name") or directory.name
            if name in result:
                name += " " + directory.name
            result[name] = readings
    return result


def sample(stop=None):
    result = dict(time=time.monotonic())
    if sys.platform != "linux":
        return result
    info = text(PROC / "cpuinfo")
    frequencies = []
    for line in info.splitlines():
        key, _, value = line.partition(":")
        if key.strip() == "model name":
            result.setdefault("model", value.strip())
        if key.strip() == "cpu MHz":
            frequencies.append(float(value))
    if frequencies:
        result["frequency"] = [min(frequencies), max(frequencies)]
    cards = devices()
    for name, read in (("cpus", processor), ("memory", memory), ("pressure", pressure),
                       ("load", os.getloadavg), ("uptime", lambda: float(text(PROC / "uptime").split()[0])),
                       ("network", network), ("disks", disks), ("filesystems", filesystems),
                       ("gpus", lambda: graphics(cards, stop)), ("sensors", lambda: hardware(cards))):
        if stop and stop.is_set():
            break
        try:
            result[name] = read()
        except (OSError, ValueError, IndexError):
            continue
    return result


class Sampler:
    def __init__(self):
        self.requests = SimpleQueue()
        self.stop = None
        threading.Thread(target=self.run, daemon=True).start()

    def configure(self, enabled):
        if enabled and self.stop is None:
            self.stop = threading.Event()
            self.requests.put(self.stop)
        elif not enabled and self.stop is not None:
            self.stop.set()
            self.stop = None

    def run(self):
        while True:
            stop = self.requests.get()
            while not stop.is_set():
                started = time.monotonic()
                data = sample(stop)
                if stop.is_set():
                    break
                emit(dict(type="monitor.sample", sample=data))
                stop.wait(1 - (time.monotonic() - started))
