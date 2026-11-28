# din-agent-cpu: how much of the computer the Assistant's commands get, so
# an agent's builds, tests and encodes don't take it over while you work.
#
# Every command an agent runs goes in din-agent.slice, one cgroup they all
# share (os/configuration.nix): Din's OpenCode plugin puts each shell command
# there (os/opencode/plugins/din/cpu.ts), and `lowcpu <command>` puts any
# other. The slice gives way to everything else (CPUWeight, IOWeight), slows
# down past half the memory (MemoryHigh), and runs only on the cores this
# chooses (AllowedCPUs):
#
#   light   a third of the threads (the default)
#   half    half of them
#   all     every core; still giving way to you
#
# Light and half take whole cores, both threads of each, so nothing the
# agent runs shares a core with yours, and the slowest ones: a laptop's
# compact or efficiency cores, the last cores where all are alike. Programs
# that size themselves by the CPUs they may use (nproc, cargo, ninja, make
# -j$(nproc), Go, Node, ffmpeg) see only those; `run` sets the job-count
# variables of those that don't.
#
# The choice is in LEVEL_FILE. The slice's cores are set at runtime, so the
# din-agent-cpu user service applies them again at every login.
#
#   din-agent-cpu get [--json]     what's chosen, and the cores it gives
#   din-agent-cpu set <level>      choose, and apply it now
#   din-agent-cpu apply            set the slice's cores for what's chosen
#   din-agent-cpu run <command…>   run a command in the slice (`lowcpu`)

SLICE=din-agent.slice
LEVEL_FILE=${XDG_CONFIG_HOME:-$HOME/.config}/din/agent-cpu
CPU_DIR=/sys/devices/system/cpu

die() {
  echo "din-agent-cpu: $*" >&2
  exit 1
}

usage() {
  die "usage: din-agent-cpu get [--json] | set <light|half|all> | apply | run <command> [args...]"
}

saved_level() {
  local line=''
  [[ -r $LEVEL_FILE ]] && { read -r line <"$LEVEL_FILE" || true; }
  case "$line" in
    half | all) echo "$line" ;;
    *) echo light ;;
  esac
}

# One line for each online thread: its core's top speed, its package, its
# core, and the thread's own number.
threads() {
  local dir cpu online pkg core freq
  for dir in "$CPU_DIR"/cpu[0-9]*; do
    cpu=${dir##*/cpu}
    online=1
    [[ -r $dir/online ]] && read -r online <"$dir/online"
    [[ $online == 1 && -r $dir/topology/core_id ]] || continue
    read -r core <"$dir/topology/core_id"
    pkg=0
    [[ -r $dir/topology/physical_package_id ]] && read -r pkg <"$dir/topology/physical_package_id"
    freq=0
    [[ -r $dir/cpufreq/cpuinfo_max_freq ]] && read -r freq <"$dir/cpufreq/cpuinfo_max_freq"
    echo "$freq $pkg $core $cpu"
  done
}

# The threads `level` gives, comma-separated, or nothing for all of them.
cpus_for() {
  local level=$1 total want
  total=$(threads | wc -l)
  case "$level" in
    light) want=$(((total + 2) / 3)) ;;
    half) want=$((total / 2)) ;;
    *) want=$total ;;
  esac
  ((want < 1)) && want=1
  ((want >= total)) && return 0
  # Slowest cores first, the last of those first; whole cores until there
  # are enough threads. (awk reads to the end, so sort isn't cut off.)
  threads | sort -k1,1n -k2,2nr -k3,3nr -k4,4n | awk -v want="$want" '
    { key = $2 " " $3 }
    key != last { if (n >= want) done = 1; last = key }
    !done { print $4; n++ }
  ' | sort -n | paste -sd, -
}

count() {
  local list=$1
  [[ -z $list ]] && { threads | wc -l; return; }
  tr ',' '\n' <<<"$list" | wc -l
}

apply() {
  local cpus
  cpus=$(cpus_for "$(saved_level)")
  # Empty AllowedCPUs= is every core.
  systemctl --user set-property --runtime "$SLICE" "AllowedCPUs=$cpus"
}

get() {
  local level cpus total threads_n
  level=$(saved_level)
  cpus=$(cpus_for "$level")
  total=$(threads | wc -l)
  threads_n=$(count "$cpus")
  if [[ ${1:-} == --json ]]; then
    printf '{"level":"%s","cpus":"%s","threads":%d,"total":%d}\n' "$level" "$cpus" "$threads_n" "$total"
  else
    echo "$level: $threads_n of $total threads${cpus:+ (CPUs $cpus)}"
  fi
}

in_slice() {
  local line
  while read -r line; do
    [[ $line == */$SLICE/* ]] && return 0
  done </proc/self/cgroup
  return 1
}

# In the slice: pinned to its cores, the job counts of tools that don't read
# the CPUs they may use, then low priority, then the command. The slice's
# AllowedCPUs holds only where the user manager is given the cpuset
# controller (os/configuration.nix does), so the pin is set here too; it's
# what nproc and the rest read either way.
inner() {
  local n cpus
  cpus=$(cpus_for "$(saved_level)")
  if [[ -n $cpus ]] && (($(nproc) > $(count "$cpus"))); then
    exec taskset -c "$cpus" "$0" inner "$@"
  fi
  n=$(nproc)
  export CARGO_BUILD_JOBS=$n MAKEFLAGS=-j$n CMAKE_BUILD_PARALLEL_LEVEL=$n \
    RAYON_NUM_THREADS=$n GOMAXPROCS=$n OMP_NUM_THREADS=$n \
    UV_THREADPOOL_SIZE=$n NIX_BUILD_CORES=$n
  # Inside the slice already (a command the plugin wrapped that runs
  # `lowcpu` itself), it's already niced.
  if (($(nice) >= 10)); then exec "$@"; fi
  exec nice -n 10 ionice -c 3 "$@"
}

run() {
  (($# > 0)) || usage
  in_slice && inner "$@"
  local self
  self=$(readlink -f "$0")
  if [[ -n ${XDG_RUNTIME_DIR:-} && -S $XDG_RUNTIME_DIR/systemd/private ]]; then
    # A scope runs the command in this process, with its environment,
    # folder, terminal and process group: whatever started it can still
    # wait on it, time it out and stop it.
    exec systemd-run --user --scope --slice="$SLICE" --quiet --collect -- "$self" inner "$@"
  fi
  # No user systemd: the same cores and priority, without the slice.
  inner "$@"
}

case "${1:-}" in
  get) get "${2:-}" ;;
  set)
    case "${2:-}" in
      light | half | all) ;;
      *) usage ;;
    esac
    mkdir -p "$(dirname "$LEVEL_FILE")"
    echo "$2" >"$LEVEL_FILE.tmp"
    mv "$LEVEL_FILE.tmp" "$LEVEL_FILE"
    apply
    get --json
    ;;
  apply) apply ;;
  run)
    shift
    run "$@"
    ;;
  inner)
    shift
    inner "$@"
    ;;
  *) usage ;;
esac
