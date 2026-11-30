//! When to lock by itself (NFR-SEC-04): looked at once a second.

use std::time::Duration;

use super::state::Reason;

/// Ticks further apart than this mean the PC slept. A backstop: Windows does not
/// always announce a sleep.
const SLEEP_GAP: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, Copy)]
pub struct Tick {
    /// Wall clock since the UNIX epoch: it keeps running while the PC sleeps.
    pub now: Duration,
    /// Time without keyboard or mouse input.
    pub idle: Duration,
}

#[derive(Default)]
pub struct Watch {
    last: Option<Duration>,
    idle_done: bool,
    was_hidden: bool,
}

impl Watch {
    /// True the first time the window is in sight again after being out of it.
    pub fn came_back(&mut self, hidden: bool) -> bool {
        let back = self.was_hidden && !hidden;
        self.was_hidden = hidden;
        back
    }

    /// The reason to lock now, if any. Each reason is given once per episode.
    pub fn tick(&mut self, t: Tick, idle_limit: Option<Duration>) -> Option<Reason> {
        let slept = self.last.is_some_and(|last| t.now.saturating_sub(last) > SLEEP_GAP);
        self.last = Some(t.now);

        let long_idle = idle_limit.is_some_and(|limit| t.idle >= limit);
        let idle = long_idle && !self.idle_done;
        self.idle_done = long_idle;

        if slept {
            Some(Reason::Sleep)
        } else if idle {
            Some(Reason::Idle)
        } else {
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const FIVE: Option<Duration> = Some(Duration::from_secs(300));

    fn at(secs: u64, idle: u64) -> Tick {
        Tick { now: Duration::from_secs(secs), idle: Duration::from_secs(idle) }
    }

    /// Runs `(time, idle)` ticks and returns what each one asked for.
    fn run(limit: Option<Duration>, ticks: &[(u64, u64)]) -> Vec<Option<Reason>> {
        let mut w = Watch::default();
        ticks.iter().map(|&(s, idle)| w.tick(at(s, idle), limit)).collect()
    }

    #[test]
    fn a_gap_over_a_minute_means_sleep() {
        let got = run(FIVE, &[(0, 0), (61, 0), (62, 0), (122, 0)]);
        assert_eq!(got, [None, Some(Reason::Sleep), None, None]);
    }

    #[test]
    fn idle_locks_once_until_input_returns() {
        use Reason::Idle;
        let got = run(FIVE, &[(1, 299), (2, 300), (3, 301), (4, 0), (5, 300)]);
        assert_eq!(got, [None, Some(Idle), None, None, Some(Idle)]);
    }

    #[test]
    fn coming_back_into_sight_is_seen_once() {
        let mut w = Watch::default();
        let seen: Vec<bool> = [false, true, true, false, false].into_iter().map(|hidden| w.came_back(hidden)).collect();
        assert_eq!(seen, [false, false, false, true, false]);
    }

    #[test]
    fn idle_off_never_locks() {
        assert_eq!(run(None, &[(1, 100_000)]), [None]);
    }
}
