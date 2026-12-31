export type Pair = [number, number];
export type Sensor = { label: string; value: number; unit: string };
export type GPU = {
  id: string; name: string; driver: string; suspended: boolean;
  busy: number | null; memoryBusy: number | null; used: number | null; total: number | null;
  gttUsed: number | null; gttTotal: number | null; link: string | null; sensors: Sensor[];
};
export type Readings = {
  cpu: number | null; memory: number | null; swap: number | null;
  gpu: Record<string, number>; network: Record<string, Pair>; disks: Record<string, Pair>;
};
export type Sample = {
  model: string | null; frequency: Pair | null; uptime: number | null; load: number[] | null;
  cores: Record<string, number>; memory: Pair | null; swap: Pair | null;
  pressure: Record<string, number>; filesystems: Record<string, Pair>;
  gpus: GPU[]; sensors: Record<string, Sensor[]>;
  history: { age: number; values: Readings }[];
};
