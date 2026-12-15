// RAM y CPU solo de la app: el bot (con npm, yt-dlp y ffmpeg) y el launcher
// (con su WebView). La CPU es el % del total del equipo, como el Administrador de tareas.

use serde::Serialize;
use std::collections::{HashMap, HashSet};
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};
use tauri::State;

use crate::AppState;

pub struct Monitor {
    sys: Option<System>,
    cores: f32,
}

#[derive(Serialize, Clone, Copy)]
pub struct Usage {
    ram: u64, // MB
    cpu: f32, // %
}

#[derive(Serialize)]
pub struct Resources {
    bot: Option<Usage>,
    launcher: Usage,
    uptime: u64,
}

impl Monitor {
    pub fn new() -> Self {
        let cores = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1) as f32;
        Self { sys: System::new().ok(), cores }
    }

    fn tree(sys: &System, root: u32) -> HashSet<Pid> {
        let mut children: HashMap<Pid, Vec<Pid>> = HashMap::new();
        for (pid, p) in sys.processes() {
            if let Some(parent) = p.parent() {
                children.entry(parent).or_default().push(*pid);
            }
        }
        let mut out = HashSet::new();
        let mut stack = vec![Pid::from_u32(root)];
        while let Some(pid) = stack.pop() {
            if out.insert(pid) {
                if let Some(c) = children.get(&pid) {
                    stack.extend(c.iter().copied());
                }
            }
        }
        out
    }

    fn usage(&self, sys: &System, pids: &HashSet<Pid>) -> Usage {
        let mut ram = 0;
        let mut cpu = 0.0;
        for pid in pids {
            if let Some(p) = sys.process(*pid) {
                ram += p.memory();
                cpu += p.cpu_usage();
            }
        }
        Usage { ram: ram / (1024 * 1024), cpu: (cpu / self.cores).min(100.0) }
    }

    pub fn read(&mut self, bot_pid: Option<u32>) -> (Option<Usage>, Usage) {
        let Some(mut sys) = self.sys.take() else { return (None, Usage { ram: 0, cpu: 0.0 }) };
        sys.refresh_processes_specifics(
            ProcessesToUpdate::All,
            true,
            ProcessRefreshKind::nothing().with_memory().with_cpu(),
        );
        let bot_tree = bot_pid.map(|p| Self::tree(&sys, p));
        let mut me = Self::tree(&sys, std::process::id());
        if let Some(b) = &bot_tree {
            me.retain(|p| !b.contains(p)); // el bot cuelga del launcher: no contarlo dos veces
        }
        let out = (bot_tree.map(|t| self.usage(&sys, &t)), self.usage(&sys, &me));
        self.sys = Some(sys);
        out
    }
}

#[tauri::command]
pub fn resources(state: State<AppState>) -> Resources {
    let status = state.bot.status();
    let (bot, launcher) = state.monitor.lock().unwrap().read(status.pid);
    Resources { bot, launcher, uptime: status.uptime_sec }
}
