//! The Assistant's programs, kept off the user's screen unless they're meant
//! to be on it.
//!
//! Every command an agent runs is in din-agent.slice (os/din-agent-cpu.sh).
//! A window one of them opens belongs on the Assistant's own screen, out of
//! the user's sight (`din screen run --hidden`, electron/agent-screen.mts),
//! or on the user's, when it chose that (`din screen run --visible`, which
//! runs the program in din-agent-visible.slice, inside din-agent.slice).
//! An agent that finds Din's sockets and opens a window on them anyway would
//! pop it up in front of whatever the user is doing, so neither compositor
//! shows one: the toplevel is refused with a protocol error, whose message
//! libwayland prints on the program's stderr, saying what to do instead.
//!
//! A guard against accidents, not a boundary: the agent runs as the user.

use smithay::reexports::wayland_server::{Client, DisplayHandle};

const AGENT_SLICE: &str = "/din-agent.slice/";
const VISIBLE_SLICE: &str = "/din-agent-visible.slice/";

/// What the program sees when its window is refused.
pub const REFUSAL: &str = "Din: the Assistant's programs can't open windows on the user's screen this way. \
Run it with `din screen run --hidden -- <command>` for the Assistant's own screen, out of the user's sight and hearing \
(for testing and anything the user needn't interact with), or `din screen run --visible -- <command>` \
for the user's screen, when they asked to see or use it";

/// The cgroup a process is in (cgroup v2's one line).
fn cgroup(pid: i32) -> Option<String> {
    let text = std::fs::read_to_string(format!("/proc/{pid}/cgroup")).ok()?;
    text.lines().find_map(|line| line.strip_prefix("0::").map(|path| format!("{path}/")))
}

/// Whether a window of this client's must be refused: it's one of the
/// Assistant's programs, and not one it ran for the user's screen (when
/// `visible_allowed`; the screen's own compositor never takes one).
pub fn refused(dh: &DisplayHandle, client: &Client, visible_allowed: bool) -> bool {
    let Ok(credentials) = client.get_credentials(dh) else { return false };
    let Some(path) = cgroup(credentials.pid) else { return false };
    path.contains(AGENT_SLICE) && !(visible_allowed && path.contains(VISIBLE_SLICE))
}
