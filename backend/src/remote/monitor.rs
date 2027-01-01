use super::{Remote, State};
use crate::Core;
use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashSet, VecDeque},
    time::{Duration, Instant},
};

type Map<T> = BTreeMap<String, T>;
type Counters = Map<[u64; 2]>;

#[derive(Debug, Deserialize, Serialize)]
struct Sensor {
    label: String,
    value: f64,
    unit: String,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Gpu {
    id: String,
    name: String,
    driver: String,
    suspended: bool,
    busy: Option<f64>,
    memory_busy: Option<f64>,
    used: Option<u64>,
    total: Option<u64>,
    gtt_used: Option<u64>,
    gtt_total: Option<u64>,
    link: Option<String>,
    sensors: Vec<Sensor>,
}

#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub(super) struct Sample {
    time: f64,
    cpus: Counters,
    memory: Map<u64>,
    network: Counters,
    disks: Counters,
    model: Option<String>,
    frequency: Option<[f64; 2]>,
    uptime: Option<f64>,
    load: Option<[f64; 3]>,
    pressure: Map<f64>,
    filesystems: Counters,
    gpus: Vec<Gpu>,
    sensors: Map<Vec<Sensor>>,
}

#[derive(Default)]
pub(super) struct Monitor {
    pub viewers: HashSet<String>,
    previous: Option<Sample>,
    history: VecDeque<(Instant, Value)>,
}

fn rates(now: &Counters, before: &Counters, elapsed: f64) -> Map<[f64; 2]> {
    now.iter()
        .filter_map(|(id, [a, b])| {
            let [x, y] = before.get(id)?;
            Some((
                id.clone(),
                [
                    a.checked_sub(*x)? as f64 / elapsed,
                    b.checked_sub(*y)? as f64 / elapsed,
                ],
            ))
        })
        .collect()
}

impl Monitor {
    fn record(&mut self, sample: Sample, now: Instant) -> Value {
        let mut cores = Map::new();
        let mut network = Map::new();
        let mut disks = Map::new();
        if let Some(before) = &self.previous
            && sample.time > before.time
        {
            let elapsed = sample.time - before.time;
            network = rates(&sample.network, &before.network, elapsed);
            disks = rates(&sample.disks, &before.disks, elapsed);
            for (id, [busy, total]) in &sample.cpus {
                if let Some([old_busy, old_total]) = before.cpus.get(id)
                    && total > old_total
                    && busy >= old_busy
                {
                    cores.insert(
                        id.clone(),
                        (100.0 * (busy - old_busy) as f64 / (total - old_total) as f64).min(100.0),
                    );
                }
            }
        }
        let usage = |total: &str, free: &str| {
            let total = *sample.memory.get(total)?;
            let available = *sample.memory.get(free)?;
            (total > 0).then_some([total.saturating_sub(available), total])
        };
        let memory = usage("MemTotal", "MemAvailable");
        let swap = usage("SwapTotal", "SwapFree");
        let percent = |pair: [u64; 2]| 100.0 * pair[0] as f64 / pair[1] as f64;
        let gpu: BTreeMap<_, _> = sample
            .gpus
            .iter()
            .filter_map(|g| Some((&g.id, g.busy?)))
            .collect();
        let point = json!({
            "cpu":cores.remove("cpu"), "memory":memory.map(percent), "swap":swap.map(percent),
            "gpu":gpu, "network":network, "disks":disks
        });
        let window = Duration::from_secs(60);
        while self
            .history
            .front()
            .is_some_and(|(at, _)| now.duration_since(*at) >= window)
        {
            self.history.pop_front();
        }
        self.history.push_back((now, point));
        let history: Vec<_> = self
            .history
            .iter()
            .map(|(at, p)| json!({"age":now.duration_since(*at).as_secs_f64(), "values":p}))
            .collect();
        let output = json!({
            "model":sample.model,"frequency":sample.frequency,"uptime":sample.uptime,
            "load":sample.load,"pressure":sample.pressure,"cores":cores,
            "memory":memory,"swap":swap,"gpus":sample.gpus,"sensors":sample.sensors,
            "filesystems":sample.filesystems,"history":history
        });
        self.previous = Some(sample);
        output
    }

    pub(super) fn update(&mut self, core: &Core, connection: &str, sample: Sample) {
        if !self.viewers.is_empty() {
            let sample = self.record(sample, Instant::now());
            core.emit_to(
                json!({"type":"monitor","connectionId":connection,"sample":sample}),
                |owner| self.viewers.contains(owner),
            );
        }
    }

    pub(super) fn failed(&mut self, core: &Core, connection: &str, error: &str) {
        if !self.viewers.is_empty() {
            self.previous = None;
            self.history.clear();
            core.emit_to(
                json!({"type":"monitor","connectionId":connection,"error":error}),
                |owner| self.viewers.contains(owner),
            );
        }
    }
}

impl State {
    pub(super) fn configure_monitor(&self) {
        if self.ready() {
            let _ = self.send(
                json!({"type":"monitor.configure","enabled":!self.monitor.viewers.is_empty()}),
            );
        }
    }
}

impl Remote {
    pub fn monitor(
        &self,
        core: &Core,
        owner: &str,
        connection: Option<&str>,
        scope: Option<&str>,
    ) -> Result<()> {
        let mut entries = self.0.lock();
        let mut changed = false;
        for (id, state) in entries.iter_mut() {
            if scope.is_none_or(|target| target == id)
                && Some(id.as_str()) != connection
                && state.monitor.viewers.remove(owner)
                && state.monitor.viewers.is_empty()
            {
                state.monitor = Monitor::default();
                state.configure_monitor();
                changed |= state.cancel_unused_retry();
            }
        }
        if let Some(id) = connection {
            let ssh = core.ssh(id)?;
            let state = entries.entry(id.to_owned()).or_default();
            if state.monitor.viewers.insert(owner.to_owned()) && state.monitor.viewers.len() == 1 {
                state.ensure_helper(core, id, ssh);
                state.configure_monitor();
            }
            if let Some(process) = state.helper_process().filter(|p| p.status == "retrying") {
                core.emit_to(
                    json!({"type":"monitor","connectionId":id,"error":process.message}),
                    |target| target == owner,
                );
            }
        }
        drop(entries);
        if changed {
            core.changed();
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn samples_use_elapsed_time_and_expire_after_one_minute() {
        let mut monitor = Monitor::default();
        let start = Instant::now();
        let first = monitor.record(
            serde_json::from_value(json!({
                "time":1, "cpus":{"cpu":[20,100]}, "network":{"eth":[100,10]},
                "memory":{"MemTotal":1000,"MemAvailable":400,"SwapTotal":0,"SwapFree":0}
            }))
            .unwrap(),
            start,
        );
        assert_eq!(first["memory"], json!([600, 1000]));
        assert!(first["swap"].is_null());
        assert!(first["history"][0]["values"]["cpu"].is_null());
        let second = monitor.record(
            serde_json::from_value(json!({
                "time":3, "cpus":{"cpu":[25,120]}, "network":{"eth":[104,10],"new":[80,10]}
            }))
            .unwrap(),
            start + Duration::from_secs(2),
        );
        assert_eq!(second["history"][1]["values"]["cpu"], 25.0);
        assert_eq!(
            second["history"][1]["values"]["network"],
            json!({"eth":[2.0,0.0]})
        );
        let third = monitor.record(
            serde_json::from_value(json!({
                "time":61,"network":{"eth":[1,1]}
            }))
            .unwrap(),
            start + Duration::from_secs(60),
        );
        assert_eq!(third["history"].as_array().unwrap().len(), 2);
        assert_eq!(third["history"][1]["values"]["network"], json!({}));
    }
}
