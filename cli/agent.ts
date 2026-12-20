// gw agent: collects system metrics on a model host and pushes them to the
// gateway. Linux reads /proc and /sys (NVIDIA through nvidia-smi, AMD through
// amdgpu sysfs); other systems report CPU and memory only.

import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statfsSync } from "node:fs";
import { cpus, freemem, loadavg, release, totalmem, uptime } from "node:os";

export interface Gpu {
  name: string;
  util: number | null;
  vramUsed: number | null;
  vramTotal: number | null;
  temp: number | null;
  power: number | null;
  powerLimit: number | null;
  fan: number | null;
}

export interface Sample {
  cpu: number | null;
  load1: number | null;
  cores: number;
  cpuTemp: number | null;
  memUsed: number | null;
  memTotal: number | null;
  swapUsed: number | null;
  swapTotal: number | null;
  diskUsed: number | null;
  diskTotal: number | null;
  netRx: number | null;
  netTx: number | null;
  uptime: number;
  os: string;
  agent: string;
  gpus: Gpu[];
  procs: Array<{ name: string; rss: number; cpu: number | null }>;
}

function read(path: string): string | null {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return null;
  }
}

function list(path: string): string[] {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}

const num = (value: string | null | undefined, scale = 1): number | null => {
  if (value == null) return null;
  const n = Number(value.trim());
  return Number.isFinite(n) ? n * scale : null;
};

function cpuTimes() {
  let idle = 0;
  let total = 0;
  for (const cpu of cpus()) {
    const t = cpu.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

function netTotals(): { rx: number; tx: number } | null {
  const text = read("/proc/net/dev");
  if (!text) return null;
  let rx = 0;
  let tx = 0;
  for (const line of text.split("\n").slice(2)) {
    const [name = "", rest = ""] = line.split(":");
    const iface = name.trim();
    // Loopback and virtual interfaces would count the same traffic twice.
    if (
      /^(lo|veth|docker|br-|virbr|cni|flannel|vnet|tap|fwbr|fwpr|fwln)/.test(
        iface,
      )
    ) {
      continue;
    }
    const fields = rest.trim().split(/\s+/);
    rx += Number(fields[0]) || 0;
    tx += Number(fields[8]) || 0;
  }
  return { rx, tx };
}

function memory() {
  const text = read("/proc/meminfo");
  if (!text) {
    return {
      memTotal: totalmem(),
      memUsed: totalmem() - freemem(),
      swapTotal: null,
      swapUsed: null,
    };
  }
  const kb = (name: string) => {
    const match = new RegExp(`^${name}:\\s+(\\d+)`, "m").exec(text);
    return match ? Number(match[1]) * 1024 : null;
  };
  const total = kb("MemTotal");
  const available = kb("MemAvailable");
  const swapTotal = kb("SwapTotal");
  const swapFree = kb("SwapFree");
  return {
    memTotal: total,
    memUsed: total !== null && available !== null ? total - available : null,
    swapTotal,
    swapUsed:
      swapTotal !== null && swapFree !== null ? swapTotal - swapFree : null,
  };
}

const CPU_SENSORS = new Set([
  "coretemp",
  "k10temp",
  "zenpower",
  "cpu_thermal",
  "soc_thermal",
]);

function cpuTemp(): number | null {
  let hottest: number | null = null;
  for (const dir of list("/sys/class/hwmon")) {
    const base = `/sys/class/hwmon/${dir}`;
    if (!CPU_SENSORS.has(read(`${base}/name`) ?? "")) continue;
    for (const file of list(base)) {
      if (!/^temp\d+_input$/.test(file)) continue;
      const c = num(read(`${base}/${file}`), 0.001);
      if (c !== null && (hottest === null || c > hottest)) hottest = c;
    }
  }
  if (hottest !== null) return hottest;
  for (const zone of list("/sys/class/thermal")) {
    const type = read(`/sys/class/thermal/${zone}/type`);
    if (type === "x86_pkg_temp" || type === "cpu-thermal") {
      return num(read(`/sys/class/thermal/${zone}/temp`), 0.001);
    }
  }
  return null;
}

function disk() {
  try {
    const s = statfsSync("/");
    return {
      diskTotal: s.blocks * s.bsize,
      diskUsed: (s.blocks - s.bfree) * s.bsize,
    };
  } catch {
    return { diskTotal: null, diskUsed: null };
  }
}

function nvidia(): Promise<Gpu[]> {
  return new Promise((resolve) => {
    execFile(
      "nvidia-smi",
      [
        "--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit,fan.speed",
        "--format=csv,noheader,nounits",
      ],
      { timeout: 5000 },
      (error, stdout) => {
        if (error) return resolve([]);
        resolve(
          stdout
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => {
              const [name, util, used, total, temp, power, limit, fan] = line
                .split(",")
                .map((field) => field.trim());
              return {
                name: name ?? "NVIDIA GPU",
                util: num(util, 0.01),
                vramUsed: num(used, 1024 * 1024),
                vramTotal: num(total, 1024 * 1024),
                temp: num(temp),
                power: num(power),
                powerLimit: num(limit),
                fan: num(fan, 0.01),
              };
            }),
        );
      },
    );
  });
}

function amd(): Gpu[] {
  const gpus: Gpu[] = [];
  for (const card of list("/sys/class/drm")) {
    if (!/^card\d+$/.test(card)) continue;
    const dev = `/sys/class/drm/${card}/device`;
    if (read(`${dev}/vendor`) !== "0x1002") continue;
    const hwmon = list(`${dev}/hwmon`)[0];
    const h = hwmon ? `${dev}/hwmon/${hwmon}` : null;
    const pwm = h ? num(read(`${h}/pwm1`)) : null;
    gpus.push({
      name:
        read(`${dev}/product_name`) ||
        `AMD GPU ${read(`${dev}/device`) ?? ""}`.trim(),
      util: num(read(`${dev}/gpu_busy_percent`), 0.01),
      vramUsed: num(read(`${dev}/mem_info_vram_used`)),
      vramTotal: num(read(`${dev}/mem_info_vram_total`)),
      temp: h ? num(read(`${h}/temp1_input`), 0.001) : null,
      power: h
        ? (num(read(`${h}/power1_average`), 1e-6) ??
          num(read(`${h}/power1_input`), 1e-6))
        : null,
      powerLimit: h ? num(read(`${h}/power1_cap`), 1e-6) : null,
      fan: pwm !== null ? pwm / 255 : null,
    });
  }
  return gpus;
}

/** The processes holding the most memory; llama-server is named by its model. */
function topProcesses(): Array<{ name: string; rss: number; cpu: null }> {
  const procs: Array<{ name: string; rss: number; cpu: null }> = [];
  for (const pid of list("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    const statm = read(`/proc/${pid}/statm`);
    const rss = (Number(statm?.split(" ")[1]) || 0) * 4096;
    if (rss < 64 * 1024 * 1024) continue;
    let name = read(`/proc/${pid}/comm`) ?? pid;
    if (name.startsWith("llama")) {
      const args = (read(`/proc/${pid}/cmdline`) ?? "").split("\0");
      const flag = args.findIndex(
        (a) => a === "--alias" || a === "-m" || a === "--model",
      );
      const model = flag >= 0 ? args[flag + 1] : undefined;
      if (model) name = `${name} ${model.split("/").pop()}`;
    }
    procs.push({ name, rss, cpu: null });
  }
  return procs.sort((a, b) => b.rss - a.rss).slice(0, 8);
}

function osName(): string {
  const pretty = /^PRETTY_NAME="?([^"\n]+)"?/m.exec(
    read("/etc/os-release") ?? "",
  )?.[1];
  return `${pretty ?? process.platform} (${release()})`;
}

/** Keeps counters between samples so CPU and network become rates. */
export class Collector {
  private cpu = cpuTimes();
  private net = netTotals();
  private at = Date.now();
  private hasNvidia = true;

  constructor(private version: string) {}

  async sample(): Promise<Sample> {
    const now = Date.now();
    const seconds = Math.max((now - this.at) / 1000, 0.001);
    const cpu = cpuTimes();
    const net = netTotals();
    const dTotal = cpu.total - this.cpu.total;
    const nv = this.hasNvidia ? await nvidia() : [];
    if (nv.length === 0) this.hasNvidia = existsSync("/dev/nvidiactl");
    const sample: Sample = {
      cpu: dTotal > 0 ? 1 - (cpu.idle - this.cpu.idle) / dTotal : null,
      load1: process.platform === "win32" ? null : (loadavg()[0] ?? null),
      cores: cpus().length,
      cpuTemp: cpuTemp(),
      ...memory(),
      ...disk(),
      netRx:
        net && this.net ? Math.max(0, (net.rx - this.net.rx) / seconds) : null,
      netTx:
        net && this.net ? Math.max(0, (net.tx - this.net.tx) / seconds) : null,
      uptime: uptime(),
      os: osName(),
      agent: `gw ${this.version}`,
      gpus: [...nv, ...amd()],
      procs: topProcesses(),
    };
    this.cpu = cpu;
    this.net = net;
    this.at = now;
    return sample;
  }
}
