//! Per-device rate limits (RFC 0001 §4.4), in this replica's memory: with N
//! replicas a caller can reach N times a limit; the defaults are sized for two.

use std::collections::HashMap;
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

/// `(method, route template, requests per minute)`, the defaults of §4.4 for
/// the routes phase 1 serves. The gate test `every_route_has_a_limit` fails
/// on a route missing here.
pub const LIMITS: &[(&str, &str, u32)] = &[
    ("POST", "/v1/devices", 10),
    ("GET", "/v1/devices", 60),
    ("DELETE", "/v1/devices/{d}", 10),
    // RFC 0003: per subject, before the console has a device.
    ("POST", "/v1/devices/{d}/sign-out", 10),
    // Read by the console on each sign-in and page load; cheap (no database).
    ("GET", "/v1/me", 120),
    ("GET", "/v1/vaults/{v}/bindings", 60),
    ("GET", "/v1/vaults/{v}/sync", 60),
    // One report per sync run; the plugin runs at most every few seconds.
    ("PUT", "/v1/vaults/{v}/sync/report", 60),
    ("GET", "/v1/tenants/{t}/notifications", 60),
    ("POST", "/v1/tenants/{t}/notifications", 10),
    ("PUT", "/v1/tenants/{t}/notifications/{n}", 10),
    ("DELETE", "/v1/tenants/{t}/notifications/{n}", 10),
    ("POST", "/v1/tenants/{t}/notifications/{n}/test", 6),
    ("GET", "/v1/tenants/{t}/notifications/{n}/deliveries", 60),
    ("GET", "/v1/vaults", 60),
    ("POST", "/v1/vaults", 10),
    ("DELETE", "/v1/vaults/{v}", 10),
    ("PUT", "/v1/vaults/{v}/bindings/{b}", 10),
    ("DELETE", "/v1/vaults/{v}/bindings/{b}", 10),
    ("GET", "/v1/admin/status", 60),
    // RFC 0009: per operator subject; the operator coalesces its events (1 s).
    ("PUT", "/v1/admin/documents", 30),
    ("POST", "/v1/vaults/{v}/chunks/missing", 600),
    // §4.4 sets a body limit, not a rate, on chunk and blob uploads; reads are 600.
    ("PUT", "/v1/vaults/{v}/chunks/{hash}", 600),
    ("GET", "/v1/vaults/{v}/chunks/{hash}", 600),
    ("PUT", "/v1/vaults/{v}/blobs/{hash}", 600),
    ("GET", "/v1/vaults/{v}/blobs/{hash}", 600),
    // RFC 0002: up to 1,000 items or 4 MiB a call.
    ("POST", "/v1/vaults/{v}/blobs/batch", 60),
    ("POST", "/v1/vaults/{v}/chunks/batch", 60),
    ("POST", "/v1/vaults/{v}/chunks/upload", 60),
    ("POST", "/v1/vaults/{v}/blobs/upload", 60),
    ("POST", "/v1/vaults/{v}/commits", 120),
    ("GET", "/v1/vaults/{v}/changes", 600),
    ("GET", "/v1/vaults/{v}/entries", 60),
    ("GET", "/v1/vaults/{v}/entries/{e}/revisions", 60),
    ("POST", "/v1/vaults/{v}/entries/{e}/restore", 60),
    ("POST", "/v1/vaults/{v}/events/ticket", 10),
    ("POST", "/v1/vaults/{v}/search", 60),
    ("POST", "/v1/vaults/{v}/tokens", 10),
    ("GET", "/v1/vaults/{v}/tokens", 60),
    ("DELETE", "/v1/vaults/{v}/tokens/{t}", 10),
    // RFC 0010: a member's share choices, and plugin installs.
    ("GET", "/v1/vaults/{v}/config/shares", 60),
    ("PUT", "/v1/vaults/{v}/config/shares/{item}", 30),
    ("DELETE", "/v1/vaults/{v}/config/shares/{item}", 30),
    ("PUT", "/v1/vaults/{v}/config/plugins/{id}", 10),
    // A socket is opened with a ticket, not a device: bounded by 4 per device instead.
    ("GET", "/v1/vaults/{v}/events", 60),
];

const WINDOW: Duration = Duration::from_secs(60);
/// A full table is swept at most this often: the sweep reads all of it.
const SWEEP: Duration = Duration::from_secs(1);
/// Tracked (caller, route) pairs at most.
pub const MAX_TRACKED: usize = 100_000;

pub fn limit_of(method: &str, route: &str) -> Option<u32> {
    LIMITS
        .iter()
        .find(|(m, r, _)| *m == method && *r == route)
        .map(|(_, _, n)| *n)
}

/// (caller, method, route template).
type WindowKey = (String, &'static str, &'static str);

#[derive(Default)]
struct Windows {
    calls: HashMap<WindowKey, (Instant, u32)>,
    swept: Option<Instant>,
}

#[derive(Default)]
pub struct RateLimiter {
    windows: Mutex<Windows>,
}

impl RateLimiter {
    /// Counts one call of `key` (a device id, or a subject before
    /// registration) on a route; `Err(seconds)` when over its limit.
    pub fn check(&self, key: &str, method: &str, route: &str) -> Result<(), u64> {
        let Some(&(m, r, limit)) = LIMITS.iter().find(|(m, r, _)| *m == method && *r == route)
        else {
            return Ok(());
        };
        let now = Instant::now();
        let mut guard = self.windows.lock().unwrap_or_else(PoisonError::into_inner);
        let Windows {
            calls: windows,
            swept,
        } = &mut *guard;
        if windows.len() >= MAX_TRACKED && swept.is_none_or(|t| now.duration_since(t) >= SWEEP) {
            *swept = Some(now);
            windows.retain(|_, (start, _)| now.duration_since(*start) < WINDOW);
        }
        let k = (key.to_owned(), m, r);
        if windows.len() >= MAX_TRACKED && !windows.contains_key(&k) {
            // shortcut: past 100,000 live callers a new one is not counted; a shared store would be needed then.
            return Ok(());
        }
        let entry = windows.entry(k).or_insert((now, 0));
        let elapsed = now.duration_since(entry.0);
        if elapsed >= WINDOW {
            *entry = (now, 0);
        }
        if entry.1 >= limit {
            let wait = WINDOW
                .saturating_sub(now.duration_since(entry.0))
                .as_secs()
                .max(1);
            return Err(wait);
        }
        entry.1 = entry.1.saturating_add(1);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_per_key_and_route_and_says_when_to_retry() {
        let l = RateLimiter::default();
        for _ in 0..10 {
            l.check("d1", "POST", "/v1/devices").unwrap();
        }
        let wait = l.check("d1", "POST", "/v1/devices").unwrap_err();
        assert!((1..=60).contains(&wait), "{wait}");
        l.check("d2", "POST", "/v1/devices").unwrap();
        l.check("d1", "GET", "/v1/devices").unwrap();
        l.check("d1", "GET", "/unlimited").unwrap();
        assert_eq!(limit_of("GET", "/v1/vaults"), Some(60));
    }

    /// A full table keeps counting the callers it holds, and is not read
    /// whole on every call.
    #[test]
    fn a_full_table_is_swept_once_a_second() {
        let l = RateLimiter::default();
        for i in 0..MAX_TRACKED {
            l.check(&i.to_string(), "POST", "/v1/devices").unwrap();
        }
        // One window ended, right after a sweep, then a second later.
        let now = Instant::now();
        let old = now.checked_sub(WINDOW + SWEEP).unwrap();
        let first = ("0".to_owned(), "POST", "/v1/devices");
        for (swept, dropped) in [(now, false), (old, true)] {
            let mut w = l.windows.lock().unwrap();
            w.calls.insert(first.clone(), (old, 1));
            w.swept = Some(swept);
            drop(w);
            l.check("late", "POST", "/v1/devices").unwrap();
            let w = l.windows.lock().unwrap();
            assert_eq!(w.calls.contains_key(&first), !dropped);
            assert_eq!(w.calls.len(), MAX_TRACKED);
        }
    }
}
