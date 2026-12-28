{ config, pkgs, lib, din, deckmon, ngit, electron, ... }:

let
  # The repo root (the flake's `din` input), normalized as os/packages.nix
  # explains.
  din-root = /. + builtins.unsafeDiscardStringContext (toString din);

  # The release this system is (os/version), which a release's tag repeats
  # (scripts/dinos-release.sh), shown in Settings → About. Updates go by
  # commit instead (din-revision below). Not package.json's: the lockfile
  # repeats that one, and changing it changes npmDepsHash.
  version = lib.fileContents ./version;

  # Din itself: its app, its compositors, din-fd and the Electron it runs on
  # (os/packages.nix), shared with the desktop module other NixOS systems
  # use (os/desktop-module.nix).
  inherit (import ./packages.nix { inherit pkgs lib din electron; }) din-app din-compositor din-fd electron-hardened din-polkit-agent din-gpu-priority;
  # QEMU with reims-vgpu's GPU, for macOS virtual machines (the vms feature,
  # below). nixpkgs' cache doesn't have it: it's one of Din's artifacts.
  qemu-reims = import ./reims-vgpu.nix { inherit pkgs lib; };
  # Din's artifacts: optional features' parts Din builds itself, which no
  # binary cache has. din-artifacts.json lists each by its store path: its
  # NAR, xz-compressed, on Blossom by its SHA-256, and its narinfo, signed
  # with Din's key, which installing it checks it against (the key is
  # trusted below). scripts/din-artifacts.sh makes them and writes the list;
  # their files go up to Blossom before the list that names them is pushed.
  dinArtifacts = builtins.fromJSON (builtins.readFile ./din-artifacts.json);
  dinArtifactsKey = "din-cache-1:TWZGgwTizKFYCVI6mQBgcrIMQqLEtX6MUer1D8pdoXk=";

  # deckmon, the AirPlay sender behind screen sharing (electron/airplay.mts),
  # from its repository (the flake's `deckmon` input). It captures the screen
  # through din-shell's wlroots screencopy and encodes with GStreamer: VA-API on
  # the GPU, x264 or OpenH264 without one. pactl gives the receiver its sound
  # output. To extend the desktop it asks din-shell for a display with no
  # screen (din-virtual-output), which it takes away again when it's done.
  deckmon-gst = with pkgs.gst_all_1; [ gstreamer gst-plugins-base gst-plugins-good gst-plugins-bad gst-plugins-ugly ];
  din-deckmon = pkgs.rustPlatform.buildRustPackage {
    pname = "deckmon";
    version = "0.2.0";
    src = deckmon + "/cli";
    cargoLock.lockFile = deckmon + "/cli/Cargo.lock";
    nativeBuildInputs = [ pkgs.pkg-config pkgs.makeWrapper ];
    buildInputs = (with pkgs.gst_all_1; [ gstreamer gst-plugins-base ]) ++ [ pkgs.libgbm ];
    postInstall = ''
      wrapProgram $out/bin/deckmon \
        --prefix GST_PLUGIN_SYSTEM_PATH_1_0 : ${lib.makeSearchPath "lib/gstreamer-1.0" (map lib.getLib (deckmon-gst ++ [ pkgs.pipewire ]))} \
        --prefix PATH : ${lib.makeBinPath [ pkgs.coreutils pkgs.pulseaudio pkgs.wlr-randr ]}
    '';
  };

  # The local UDP ports AirPlay receivers send timing and sound control to,
  # three per session; the firewall lets them in (below).
  airplayPorts = { from = 7010; to = 7039; };

  # LocalSend's port, TCP and UDP, which the firewall lets in (below).
  localSendPort = 53317;

  # The port BitTorrent peers reach Torrents' Transmission on (PEER_PORT in
  # electron/torrents.mts), TCP and UDP (uTP, DHT), which the firewall lets
  # in (below).
  torrentPeerPort = 51413;

  # pkexec inside appimage-run's sandbox, where the real one can't work (see
  # programs.appimage, below): the user's systemd runs the real one outside.
  # In here /run/wrappers/bin/pkexec is this script; out there it's pkexec.
  appimagePkexec = pkgs.writeShellApplication {
    name = "pkexec";
    text = ''
      env=()
      for name in DISPLAY XAUTHORITY WAYLAND_DISPLAY; do
        if [[ -n "''${!name:-}" ]]; then env+=(-E "$name"); fi
      done
      exec ${pkgs.systemd}/bin/systemd-run --user --pipe --wait --quiet --collect \
        "''${env[@]}" -- /run/wrappers/bin/pkexec "$@"
    '';
  };

  # Optional features: parts of the system that aren't in it until someone
  # turns them on, in Settings → Optional Features or with `din features`
  # (electron/features.mts). Each is a few packages from the system's own
  # nixpkgs, its `parts`, pinned like the rest but named by the paths they
  # build alone, so none of them is in the system, nor anything about how
  # they're made: installing one downloads each from the binary cache, which
  # has everything nixpkgs builds (scripts/dinos-release.sh checks), as the
  # user through the Nix daemon, to a link at
  # ~/.local/state/din/features/<id>/<part> that keeps it from being
  # collected. A part that's a plain download (the Whisper model, from
  # Hugging Face) gives its URL and hash, and lands where fetchurl would put
  # it; one with `unpack` (the .NET runtime) is an archive unpacked in the
  # store, as `nix store prefetch-file --unpack` and fetchzip both make it,
  # a lone top folder taken off. Everything that uses one finds it through those links (the
  # launcher's PATH and DIN_* variables, below, and nix-ld's library path),
  # so it works the moment it's installed, and is simply missing until then.
  # System updates bring installed ones up to date (os/din-update.sh).
  # Together they're over 2 GB the disk image doesn't carry. `size` is what
  # installing one takes, about, for Settings to show. `default` ones come
  # with the computer all the same: Din downloads them in the background
  # once it's installed (never from a live USB stick), until the user
  # removes one.
  featuresDir = "/home/din/.local/state/din/features";
  whisperModel = {
    name = "ggml-large-v3-turbo-q5_0.bin";
    url = "https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-large-v3-turbo-q5_0.bin";
    hash = "sha256-OUIhcJzVrR9AxG5gMcphvOiJMebgiMGIKUxtWlX/p+I=";
  };
  # .NET, the runtime most Windows programs written in C# since 2020 need
  # (its WinForms and WPF in the Desktop part), which Wine Mono, standing in
  # for the old .NET Framework, isn't: without it they open Microsoft's
  # "You must install .NET Desktop Runtime" box. MIT-licensed, and
  # Microsoft's builds are free to pass on. Its zips, from the release
  # metadata (builds.dotnet.microsoft.com/dotnet/release-metadata/<major>/
  # releases.json, whose SHA-512s they were checked against), unpacked;
  # each part's hash is its unpacked tree's (nix store prefetch-file
  # --unpack --name <name> <url>). electron/windows-apps.mts links them into
  # the prefix's C:\Program Files\dotnet (DIN_WINE_DOTNET, below).
  dotnetVersion = "10.0.14";
  dotnetPart = { kind, file, arch, hash }: {
    name = "${file}-${dotnetVersion}-win-${arch}";
    url = "https://builds.dotnet.microsoft.com/dotnet/${kind}/${dotnetVersion}/${file}-${dotnetVersion}-win-${arch}.zip";
    unpack = true;
    inherit hash;
  };
  dinFeatures = {
    # Wine, for Windows programs (electron/windows-apps.mts). The WoW64 build
    # runs 32- and 64-bit programs without 32-bit host libraries. The Full
    # variant is the one that embeds the Wine Mono and Gecko installers (.NET
    # Framework and the HTML engine), so a new prefix gets them with no
    # download prompt. Then .NET (above), 64- and 32-bit, and Direct3D on
    # Vulkan, which games need to run well, or at all: DXVK (Direct3D 8 to
    # 11, nixpkgs' MinGW builds) and vkd3d-proton (12, its own release,
    # since nixpkgs has no Windows build of it; LGPL-2.1).
    windows = {
      title = "Windows apps";
      description = "Wine, which runs Windows programs like apps of their own.";
      size = 1240;
      parts = {
        wine = pkgs.wineWow64Packages.stableFull;
        dotnet-x64 = dotnetPart { kind = "Runtime"; file = "dotnet-runtime"; arch = "x64"; hash = "sha256-Zid4ksYbIcV9zfRVCOlnxn8xdKbGSyUHonQ4KtGnMbs="; };
        dotnet-desktop-x64 = dotnetPart { kind = "WindowsDesktop"; file = "windowsdesktop-runtime"; arch = "x64"; hash = "sha256-oBmXmfy+ccpJXX49pTOGyMvUn8MNRn2PquXstvOFI8M="; };
        dotnet-x86 = dotnetPart { kind = "Runtime"; file = "dotnet-runtime"; arch = "x86"; hash = "sha256-tfadfuGzK/tl8VqfRPYbV2oWrGgFTtkI3tejlcdYJoA="; };
        dotnet-desktop-x86 = dotnetPart { kind = "WindowsDesktop"; file = "windowsdesktop-runtime"; arch = "x86"; hash = "sha256-pKKDN17zi0biQx1XG1HfXcOEJJkU9uQm326ViV076RA="; };
        dxvk-x64 = pkgs.dxvk.dxvk64;
        dxvk-x86 = pkgs.dxvk.dxvk32;
        vkd3d = {
          name = "vkd3d-proton-2.14.1";
          url = "https://github.com/HansKristian-Work/vkd3d-proton/releases/download/v2.14.1/vkd3d-proton-2.14.1.tar.zst";
          unpack = true;
          hash = "sha256-eOP8F9NCDf+fe6/2fF7REvLL2wXEpu7WetmnVRWK2jU=";
        };
      };
    };
    # Virtual machines (electron/vms.mts): QEMU, swtpm for their TPMs, and
    # OVMF with Microsoft's Secure Boot keys (OVMF_VARS.ms.fd), for Windows;
    # and reims-vgpu's QEMU, which draws a Mac on this computer's GPU
    # (reims-vgpu.nix), one of Din's artifacts.
    vms = {
      title = "Virtual machines";
      description = "QEMU, for the Virtual Machines app: Windows, macOS and Linux in a window.";
      size = 560;
      parts = { qemu = pkgs.qemu_kvm; qemu-reims = qemu-reims; swtpm = pkgs.swtpm; ovmf = pkgs.OVMFFull.fd; };
    };
    # The Games app's emulators (electron/games.mts, game-systems.mts):
    # RetroArch, its menu's assets, its controller profiles, the cores' info
    # and the shaders (sharp-bilinear, for pixel art), and a part for each
    # core, all free software in the binary cache (Genesis Plus GX, PicoDrive
    # and Snes9x aren't free, so they'd be built here; SMS Plus GX, BlastEm
    # and bsnes stand in).
    games = {
      title = "Games";
      description = "RetroArch and its emulators, for the Games app: Nintendo, Sega, PlayStation and more.";
      size = 410;
      parts = {
        retroarch = pkgs.retroarch-bare;
        assets = pkgs.retroarch-assets;
        autoconfig = pkgs.retroarch-joypad-autoconfig;
        core-info = pkgs.libretro-core-info;
        shaders = pkgs.libretro-shaders-slang;
      } // lib.mapAttrs' (name: core: lib.nameValuePair "core-${name}" core) {
        inherit (pkgs.libretro)
          mesen bsnes sameboy mgba mupen64plus melondsds smsplus-gx blastem beetle-ngp
          beetle-vb flycast pcsx-rearmed beetle-pce-fast stella prosystem beetle-wswan;
      };
    };
    # Dictation's speech recognizer (electron/dictation.mts), and Studio's
    # transcripts (electron/capture.mts): whisper.cpp on the GPU through
    # Vulkan, and Whisper large-v3-turbo quantized to about 550 MB.
    dictation = {
      title = "Dictation & transcripts";
      description = "Whisper, which turns speech into text on this computer, for dictation and Studio’s captions.";
      size = 630;
      default = true;
      parts = { whisper = pkgs.whisper-cpp-vulkan; model = whisperModel; };
    };
    # AI models on this computer, for the assistant (electron/
    # local-models.mts): Ollama, its Vulkan build, which runs them on AMD,
    # Intel and NVIDIA GPUs alike, integrated ones included (ROCm's is 4 GB,
    # and AMD's alone). Din runs its server, where OpenCode's Ollama provider
    # finds it, and `ollama` is on PATH; idle it's a few tens of megabytes.
    # The models are the user's own downloads, from Settings → Assistant, in
    # ~/.ollama.
    local-ai = {
      title = "Local AI models";
      description = "Ollama, which runs AI models on this computer, for an assistant that works offline and keeps everything here.";
      size = 160;
      default = true;
      parts = { ollama = pkgs.ollama-vulkan; };
    };
    # Din's voice (electron/speech.mts): sherpa-onnx's library, opened by
    # din-tts (below), reading Kokoro 1.0 (Apache-2.0, 82M parameters) on the
    # CPU about five times faster than it speaks. Full precision: int8 was
    # half as fast on this kind of CPU, and sounded worse. The model is
    # k2-fsa's packaging of it, with espeak-ng's data and Kokoro's lexicons;
    # the hash is its unpacked tree's. The clone-* parts are Pocket TTS
    # (Kyutai's, CC-BY-4.0, 100M parameters), which speaks in the voice of a
    # recording, for the Assistant's calls in the user's own: the model
    # alone, as any recording is the user's to choose and stays in their
    # home. din-tts says why it's this export. Silero VAD (MIT, 2 MB), as
    # sherpa-onnx publishes it, tells speech from other sound on calls
    # (din-vad, below).
    speech = {
      title = "Speech";
      description = "Kokoro, which reads text aloud on this computer, for the Assistant’s spoken replies and calls, and Pocket TTS, for calls in your own voice.";
      size = 672;
      parts = {
        sherpa = pkgs.sherpa-onnx;
        kokoro = {
          name = "kokoro-multi-lang-v1_0";
          url = "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-multi-lang-v1_0.tar.bz2";
          unpack = true;
          hash = "sha256-HKrjB25Dqlu7p000Js6S6+y32h/dDEjn7vQqWnCU74E=";
        };
        vad = {
          name = "silero_vad.onnx";
          url = "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx";
          hash = "sha256-niRJ4Qh0ltjUyrqQfyPgvT942R+lUkebucI6wJy7H9Y=";
        };
      } // lib.mapAttrs' (id: file: lib.nameValuePair "clone-${id}" {
        name = "pocket-tts-${baseNameOf file.path}";
        url = "https://huggingface.co/${file.path}";
        inherit (file) hash;
      }) (let
        model = "KevinAHM/pocket-tts-onnx/resolve/58a6d00cf13d239b6748cb0769f35c580a8f606c/onnx/english_2026-04";
        # Its tokenizer, as sherpa-onnx reads it.
        tokenizer = "csukuangfj2/sherpa-onnx-pocket-tts-int8-2026-01-26/resolve/4145e1e8ec6c81dc73a28641c6ab031ab57ea5b3";
      in {
        main = { path = "${model}/flow_lm_main_int8.onnx"; hash = "sha256-+b2BBreaAZLBxDOZq5OPskkAqVwcWZhw11qITpkAARY="; };
        flow = { path = "${model}/flow_lm_flow_int8.onnx"; hash = "sha256-PdeB7lq+6eGVMgvwEGvr1jcqhSs7NjUlJO54tAVUY10="; };
        encoder = { path = "${model}/mimi_encoder.onnx"; hash = "sha256-hT4spiO4eC2Uw3RexhM7/f984z2bERKL0p6gPyjXbj0="; };
        decoder = { path = "${model}/mimi_decoder_int8.onnx"; hash = "sha256-NjBFCjKXoQF5KmrGZhnrxwq5FrJl5iIMKvrvixZz+SU="; };
        text = { path = "${model}/text_conditioner.onnx"; hash = "sha256-Ts7plftp+Fx6dJPRH3te4V2ZUPrMerP1ycSe8eA4R7s="; };
        bos = { path = "${model}/bos_before_voice.npy"; hash = "sha256-9G7fT3AHt7pOpYgx9J0APlnhZ7RkHES7Ot3+kjGngLE="; };
        vocab = { path = "${tokenizer}/vocab.json"; hash = "sha256-b7ZGNGz5MQFvcMSSGqsJAM56MEuJPLAhNcdOKUq/6gE="; };
        scores = { path = "${tokenizer}/token_scores.json"; hash = "sha256-W+LyeMr5uYAHQfD9gr/2d/SUPsdkw1b5ByE0NLYi2Vg="; };
      });
    };
    # WebKitGTK, the system webview Tauri, wry and other GTK webview apps
    # load instead of bundling a browser engine, on nix-ld's library path
    # (below).
    webkit = {
      title = "Web view for Linux apps";
      description = "WebKitGTK, which downloaded Linux apps built with Tauri and other GTK web views need.";
      size = 200;
      parts = { webkitgtk = pkgs.webkitgtk_4_1; libsoup = pkgs.libsoup_3; };
    };
    # Rootless Podman (also answering to `docker`, below) and distrobox, a
    # full Ubuntu, Fedora or Arch userland with its own package manager,
    # sharing $HOME; docker-compose, which runs the Servers app's servers
    # (Umbrel apps, electron/servers.mts) on Podman's API; and yq and
    # Docker's own command, which Umbrel apps' hooks use, in their sandbox
    # (electron/server-hooks.mts). Docker's command isn't the `docker` on
    # PATH: that's Podman's (below), ahead of the features' folders. The
    # system keeps their configuration (virtualisation.containers, below);
    # this is the programs.
    containers = {
      title = "Linux containers";
      description = "Podman, Docker’s command, docker-compose and distrobox: servers in the Servers app, and other Linux systems’ software in containers.";
      size = 390;
      parts = { podman = config.virtualisation.podman.package; distrobox = pkgs.distrobox; docker-compose = pkgs.docker-compose; yq = pkgs.yq-go; docker-cli = pkgs.docker-client; };
    };
  };
  # A part is a package, or a download ({ name, url, hash }, and `unpack`).
  isDownload = part: part ? url;
  # An unpacked one as `nix store prefetch-file --unpack` makes it, which is
  # what installing it runs: one folder at the top is taken off, several
  # things are left as they are.
  fetchPart = part: if part.unpack or false
    then pkgs.fetchzip {
      inherit (part) name url hash;
      stripRoot = false;
      postFetch = ''
        shopt -s dotglob
        top=("$out"/*)
        if [ ''${#top[@]} = 1 ] && [ -d "''${top[0]}" ]; then
          mv "''${top[0]}" "$TMPDIR/top" && rmdir "$out" && mv "$TMPDIR/top" "$out"
        fi
      '';
    }
    else pkgs.fetchurl { inherit (part) name url hash; };
  partPath = part: builtins.unsafeDiscardStringContext
    (if isDownload part then (fetchPart part).outPath else part.outPath);
  # A feature's part, as everything that uses it finds it.
  featurePart = id: part: "${featuresDir}/${id}/${part}";
  # What Settings and the updater read: each feature's parts, by the paths
  # they build, without their context, so neither they nor how they're
  # built are in the system.
  featuresManifest = pkgs.writeText "din-features.json" (builtins.toJSON (lib.mapAttrs
    (id: f: {
      inherit (f) title description;
      size = f.size * 1000 * 1000;
      default = f.default or false;
      parts = lib.mapAttrs (name: part: { path = partPath part; }
        // lib.optionalAttrs (isDownload part) { inherit (part) name url hash; unpack = part.unpack or false; }
        // lib.optionalAttrs (dinArtifacts ? ${partPath part}) { nar = dinArtifacts.${partPath part}; }) f.parts;
    })
    dinFeatures));
  # Their programs, for PATH: whatever isn't installed is a folder that
  # isn't there.
  featuresPath = lib.concatStringsSep ":" (lib.concatLists (lib.mapAttrsToList
    (id: f: lib.mapAttrsToList (name: _: "${featurePart id name}/bin")
      (lib.filterAttrs (_: part: !isDownload part) f.parts))
    dinFeatures));
  # Docker's command, for Podman once Linux containers are installed.
  docker = pkgs.writeShellScriptBin "docker" ''
    podman=${featurePart "containers" "podman"}/bin/podman
    if [ ! -x "$podman" ]; then
      echo "docker: install Linux containers in Settings → Optional Features (din features install containers)" >&2
      exit 127
    fi
    exec "$podman" "$@"
  '';

  # Din's voice kept loaded (os/din-tts.c, electron/speech.mts): built
  # against sherpa-onnx's header only, and opening its library at run time
  # from the Speech optional feature, so the system doesn't carry it.
  din-tts = pkgs.stdenv.mkDerivation {
    name = "din-tts";
    src = ./din-tts.c;
    dontUnpack = true;
    buildPhase = "$CC -O2 -Wall -I${pkgs.sherpa-onnx}/include -o din-tts $src -ldl";
    installPhase = "install -Dm755 din-tts $out/bin/din-tts";
    disallowedReferences = [ pkgs.sherpa-onnx ];
  };
  # Speech told from other sound on calls (os/din-vad.c, electron/
  # phone-listen.mts), opening the same library the same way.
  din-vad = pkgs.stdenv.mkDerivation {
    name = "din-vad";
    src = ./din-vad.c;
    dontUnpack = true;
    buildPhase = "$CC -O2 -Wall -I${pkgs.sherpa-onnx}/include -o din-vad $src -ldl";
    installPhase = "install -Dm755 din-vad $out/bin/din-vad";
    disallowedReferences = [ pkgs.sherpa-onnx ];
  };

  # The privileged half of the Installer app, which copies a live USB boot
  # onto the computer's own disk (see the script, and electron/installer.mts).
  din-installer = pkgs.writeShellApplication {
    name = "din-install";
    runtimeInputs = with pkgs; [
      coreutils util-linux gawk gnugrep gnused jq rsync pv findutils dosfstools
      e2fsprogs btrfs-progs efibootmgr systemd cryptsetup lvm2 openssl
      config.services.nostrd.package
    ];
    text = builtins.readFile ./din-pristine.sh + builtins.readFile ./din-install.sh;
  };

  # The privileged half of USB Flasher, which writes disk images to USB
  # drives and memory cards (see the script, and electron/usb-flasher.mts).
  # It's Din's own copy, in electron/, which Din runs with `sudo -A` where
  # this one isn't. It decides for itself which drives may be written
  # (removable ones, with nothing on them in use, never the boot disk) and
  # reads the image from stdin, opened by Din as the user, so sudo runs it
  # without asking.
  din-flasher = pkgs.writeShellApplication {
    name = "din-flash";
    runtimeInputs = with pkgs; [ coreutils util-linux gawk gnugrep gnused ];
    text = builtins.readFile (din-root + "/electron/din-flash.sh");
  };

  # The privileged half of system updates, which builds Din's source and
  # stages it for the next boot (see the script, din-update.service below,
  # and electron/updater.mts).
  din-updater = pkgs.writeShellApplication {
    name = "din-update";
    runtimeInputs = with pkgs; [
      coreutils util-linux gnugrep gnused gawk diffutils jq git ngit systemd config.nix.package
    ];
    text = builtins.readFile ./din-update.sh;
  };

  # The privileged half of Settings → Keyboard, which sets the system's
  # keyboard layout (see the script, and electron/keyboard.mts).
  din-keyboard = pkgs.writeShellApplication {
    name = "din-keyboard";
    runtimeInputs = with pkgs; [ coreutils gnugrep systemd libxkbcommon ckbcomp din-boot-screen ];
    text = builtins.readFile ./din-keyboard.sh;
  };

  # The privileged half of Settings → Battery's charge limit, which chooses
  # where charging stops (see the script, and electron/main.mts).
  din-charge-limit = pkgs.writeShellApplication {
    name = "din-charge-limit";
    runtimeInputs = with pkgs; [ coreutils systemd ];
    text = builtins.readFile ./din-charge-limit.sh;
  };

  # The privileged half of Settings → Battery & Power's "When the lid is
  # closed", which can keep the computer running with the lid shut (see the
  # script, and electron/lid.mts).
  din-lid = pkgs.writeShellApplication {
    name = "din-lid";
    runtimeInputs = with pkgs; [ coreutils systemd ];
    text = builtins.readFile ./din-lid.sh;
  };

  # The privileged half of Settings → Date & Time, which sets the time zone
  # and the clock (see the script, and electron/datetime.mts).
  din-time = pkgs.writeShellApplication {
    name = "din-time";
    runtimeInputs = with pkgs; [ coreutils gnugrep systemd din-boot-screen ];
    text = builtins.readFile ./din-time.sh;
  };

  # The privileged half of Settings → About → Name, which renames the
  # computer (see the script, and electron/hostname.mts).
  din-hostname = pkgs.writeShellApplication {
    name = "din-hostname";
    runtimeInputs = [ pkgs.systemd config.services.avahi.package ];
    text = builtins.readFile ./din-hostname.sh;
  };

  # The privileged half of Settings → Wi-Fi → Tor, which turns Tor on and
  # off (see the script, and electron/tor.mts).
  din-tor = pkgs.writeShellApplication {
    name = "din-tor";
    runtimeInputs = with pkgs; [ coreutils systemd ];
    text = builtins.readFile ./din-tor.sh;
  };

  # The privileged half of Settings → Firewall → Remote Login, which turns
  # the SSH server on and off (see the script, and electron/firewall.mts).
  din-ssh = pkgs.writeShellApplication {
    name = "din-ssh";
    runtimeInputs = with pkgs; [ coreutils systemd ];
    text = builtins.readFile ./din-ssh.sh;
  };

  # The privileged half of Settings → Wi-Fi's reset, which starts the WiFi
  # cards over when their drivers stop working (see the script, and
  # electron/network.mts).
  din-wifi = pkgs.writeShellApplication {
    name = "din-wifi";
    runtimeInputs = with pkgs; [ coreutils gnused kmod ];
    text = builtins.readFile ./din-wifi.sh;
  };

  # The privileged half of Settings → Firewall, which lets the ports the
  # user chooses through the firewall (see the script, and
  # electron/firewall.mts). It's the firewall's own iptables.
  din-firewall = pkgs.writeShellApplication {
    name = "din-firewall";
    runtimeInputs = [ pkgs.coreutils config.networking.firewall.package ];
    text = builtins.readFile ./din-firewall.sh;
  };

  # Adds and removes the interface Quick Share's Wi-Fi hotspot runs on (see
  # the script, and electron/quickshare-hotspot.mts).
  din-hotspot = pkgs.writeShellApplication {
    name = "din-hotspot";
    runtimeInputs = with pkgs; [ coreutils iw ];
    text = builtins.readFile ./din-hotspot.sh;
  };

  # Quick Share's Bluetooth helper (electron/quickshare-bt.py) takes the
  # RFCOMM connections BlueZ hands over on D-Bus.
  quickshare-python = pkgs.python3.withPackages (ps: [ ps.dbus-python ps.pygobject3 ]);

  # Puts what the boot screen shows on the boot partition (see the script,
  # and electron/boot-screen.mts).
  din-boot-screen = pkgs.writeShellApplication {
    name = "din-boot-screen";
    runtimeInputs = with pkgs; [ coreutils util-linux ];
    text = builtins.readFile ./din-boot-screen.sh;
  };

  lockPython = pkgs.python3.withPackages (ps: [ ps.dbus-next ]);
  lockSources = pkgs.runCommand "din-lock-sources" {} ''
    mkdir -p "$out"
    cp ${./din-lock.py} "$out/din-lock.py"
    cp ${./din-fingerprint.py} "$out/din_fingerprint.py"
  '';

  # The lock screen: the boot screen again, on its own terminal.
  din-lock = pkgs.writeShellApplication {
    name = "din-lock";
    runtimeInputs = [ config.boot.plymouth.package config.systemd.package ];
    text = ''
      export DIN_LIBCRYPT=${pkgs.libxcrypt}/lib/libcrypt.so.2
      export DIN_LIBDRM=${pkgs.libdrm}/lib/libdrm.so.2
      exec ${lockPython}/bin/python3 -E -s ${lockSources}/din-lock.py "$@"
    '';
  };

  # Pairs an Apple accessory over Bluetooth when it's plugged in by USB, as a
  # Mac does (see the script, and din-apple-pair@ below).
  din-apple-pair = pkgs.writeShellApplication {
    name = "din-apple-pair";
    runtimeInputs = [ pkgs.python3 config.systemd.package ];
    text = ''
      exec python3 -I ${./din-apple-pair.py} "$@"
    '';
  };

  # The `din` command: everything a user can do on Din, from a shell
  # (docs/din-command.md). Its client, din-cli.mjs (compiled with the rest
  # of electron/ and installed with it), runs on Din's own Electron as
  # Node: the binary itself, not nixpkgs' wrapper, whose Chromium flags
  # Node would take for arguments.
  din-cli = pkgs.writeShellScriptBin "din" ''
    ELECTRON_RUN_AS_NODE=1 exec ${electron-hardened}/libexec/electron/electron ${din-app}/share/din/din-cli.mjs "$@"
  '';

  # Unlocks and re-keys `din`'s login keyring with the computer's password,
  # and leaves Passwords the key for its first vault (see the script).
  din-keyring = pkgs.writeShellApplication {
    name = "din-keyring";
    runtimeInputs = [
      (pkgs.python3.withPackages (ps: [ ps.argon2-cffi ]))
      pkgs.util-linux pkgs.coreutils pkgs.libsecret config.systemd.package
    ];
    text = ''
      exec python3 ${./din-keyring.py} "$@"
    '';
  };

  # Unlocks and re-keys `din`'s GPG keys with the computer's password (see the
  # script).
  din-gpg = pkgs.writeShellApplication {
    name = "din-gpg";
    runtimeInputs = [ pkgs.python3 pkgs.util-linux config.programs.gnupg.package ];
    text = ''
      exec python3 ${./din-gpg.py} "$@"
    '';
  };

  # Changes the computer's password: the disk's, nostrd's, the keyring's, the
  # GPG keys' and `din`'s together (see the script).
  din-password = pkgs.writeShellApplication {
    name = "din-password";
    runtimeInputs = with pkgs; [ python3 util-linux cryptsetup shadow ] ++ [ config.systemd.package din-keyring din-gpg ];
    text = ''
      export DIN_LIBCRYPT=${pkgs.libxcrypt}/lib/libcrypt.so.2
      exec python3 ${./din-password.py} "$@"
    '';
  };

  # Erases the computer back to official DinOS with no files, settings or
  # password, then restarts it (see the script, din-erase.target below, and
  # electron/erase.mts).
  din-eraser = pkgs.writeShellApplication {
    name = "din-erase";
    runtimeInputs = with pkgs; [
      coreutils util-linux gawk gnused jq git cryptsetup btrfs-progs shadow procps
      config.systemd.package config.nix.package config.boot.plymouth.package
    ] ++ [ din-password ];
    text = builtins.readFile ./din-pristine.sh + builtins.readFile ./din-erase.sh;
  };

  # sudo's askpass helper: asks for the password in Din when sudo has no
  # terminal to ask on (see the script, and electron/askpass.mts).
  din-askpass = pkgs.writeShellApplication {
    name = "din-askpass";
    runtimeInputs = [ pkgs.python3 ];
    text = ''
      exec python3 -I ${./din-askpass.py} "$@"
    '';
  };

  # Din's logo, on its own: the initrd draws it, and taking it from din-src
  # would make every commit of Din's a new initrd, which only a restart of
  # the computer loads (os/din-update.sh's needs_for).
  din-logo = builtins.path { path = din-root + "/public/din-logo.svg"; name = "din-logo.svg"; };

  # The boot and unlock screen: a Plymouth script theme (boot-screen/), with
  # the images it draws with made here. Its ImageDir is under /run, where
  # the initrd puts those and the user's wallpaper (dinos-boot-screen, below).
  boot-screen-theme = pkgs.runCommand "dinos-boot-screen" {
    nativeBuildInputs = [ pkgs.imagemagick pkgs.librsvg ];
  } ''
    dir=$out/share/plymouth/themes/din
    mkdir -p $dir
    cp ${./boot-screen/din.script} $dir/din.script
    cat >$dir/din.plymouth <<EOF
    [Plymouth Theme]
    Name=DinOS
    Description=Din's boot and unlock screen
    ModuleName=script

    [script]
    ImageDir=/run/din-boot
    ScriptFile=$dir/din.script
    EOF
    magick -size 1x1 xc:black $dir/black.png
    magick -size 1x1 xc:'rgba(255,255,255,0.18)' $dir/bar-track.png
    magick -size 1x1 xc:white $dir/bar-fill.png
    magick -size 1x1 xc:white $dir/cursor.png
    magick -size 640x96 xc:none -fill 'rgba(255,255,255,0.14)' \
      -stroke 'rgba(255,255,255,0.32)' -strokewidth 2 \
      -draw 'roundrectangle 1,1 638,94 47,47' $dir/field.png
    rsvg-convert -h 96 ${din-logo} -o $dir/logo.png
  '';

  # Succeeds when the partition UUID given is the boot loader's ESP, from
  # systemd-boot's LoaderDevicePartUUID variable (UTF-16, after 4 bytes of
  # attributes).
  isBootedEsp = pkgs.writeShellScript "is-booted-esp" ''
    var=/sys/firmware/efi/efivars/LoaderDevicePartUUID-4a67b082-0a4c-41cf-b6c7-440b29bb8c4f
    [ -r "$var" ] || exit 1
    loader=$(${pkgs.coreutils}/bin/tail -c +5 "$var" | ${pkgs.coreutils}/bin/tr -d '\0' | ${pkgs.coreutils}/bin/tr A-F a-f)
    [ -n "$1" ] && [ "$loader" = "$(echo "$1" | ${pkgs.coreutils}/bin/tr A-F a-f)" ]
  '';

  # libmtp marks MTP devices ID_MTP_DEVICE, which electron/phone-usb.mts looks
  # for: its hwdb lists the devices it knows, and its rules probe the rest.
  # Both are in libmtp's `out` output, but services.udev.packages keeps only
  # each package's `bin` output (lib.getBin), which has neither, so they're
  # named from `out` itself.
  libmtpUdevRules = pkgs.runCommand "libmtp-udev-rules" { } ''
    mkdir -p $out/lib/udev/rules.d $out/lib/udev/hwdb.d
    ln -s ${pkgs.libmtp.out}/lib/udev/rules.d/69-libmtp.rules $out/lib/udev/rules.d/
    ln -s ${pkgs.libmtp.out}/lib/udev/hwdb.d/69-libmtp.hwdb $out/lib/udev/hwdb.d/
  '';

  # Game controllers' udev rules without their /dev/uinput lines, which
  # give it to the logged-in user (the game controllers' section, below,
  # says why it's root's alone). Each is a static node tagged `uaccess`,
  # which udev records as it reads its rules and logind makes an ACL of
  # whatever a later rule says, so the lines go rather than being undone.
  withoutUinput = name: rules: pkgs.runCommand "${name}-without-uinput" { } ''
    mkdir -p $out/lib/udev/rules.d
    for f in ${rules}/lib/udev/rules.d/*.rules; do
      grep -v 'KERNEL=="uinput"' "$f" >$out/lib/udev/rules.d/$(basename "$f") || true
    done
    if cat $out/lib/udev/rules.d/*.rules | grep -v '^[[:space:]]*#' | grep uinput; then
      echo "uinput is still in these rules" >&2
      exit 1
    fi
  '';
  steamDeviceRules = withoutUinput "steam-devices-udev-rules" pkgs.steam-devices-udev-rules;
  gameDeviceRules = withoutUinput "game-devices-udev-rules" pkgs.game-devices-udev-rules;

  # Launcher: Electron running the Din host on Wayland (din-shell provides
  # the compositor), GPU-accelerated. `extraFlags` exists so the QEMU demo
  # variant below can swap in software rendering.
  # python3 must be on PATH for the Terminal app's pty host (pty-host.py),
  # nmcli for the Settings app's WiFi bridge, brightnessctl + gammastep for the
  # Settings/menu-bar brightness bridge (backlight + night light), wpctl
  # (wireplumber) for the Settings sound bridge's device/stream control and
  # pw-play (pipewire) for its test tone, pactl (pulseaudio's client, talking
  # to pipewire-pulse) for its change monitor and card profiles, wlr-randr
  # for the Settings display bridge's monitor arrangement (via din-shell),
  # Xwayland for X11 apps on the
  # embedded display native Linux apps run on (electron/native-display.mts)
  # and Xvfb for its fallback, setxkbmap plus xkeyboard-config's rules for
  # their keyboard layout (electron/keyboard.mts), gsettings (glib) for the
  # pointer's theme and size (electron/cursor.mts), xsettingsd for X apps'
  # settings (electron/xsettings.mts), bsdtar (libarchive), 7-Zip (the free build, without unRAR),
  # unar plus gzip/xz/bzip2/zstd for the Files app's archives, and
  # bubblewrap to sandbox them (electron/files.mts), CUPS's tools and poppler's
  # pdftoppm/pdfinfo for printing and its previews (electron/printing.mts),
  # jmtpfs, ifuse and libimobiledevice's tools for phones plugged in by USB
  # (electron/phone-usb.mts), and sudo (from /run/wrappers) for
  # the Installer's, USB Flasher's, the updater's, the keyboard layout's, the time zone's,
  # Tor's, the WiFi reset's, Quick Share's hotspot's and the firewall's helpers, and for checking the password
  # Din takes for sudo (electron/askpass.mts). Last, the optional features'
  # programs (Wine's, for Windows programs' Start-menu entries).
  # How much of the computer the Assistant's commands get (see the script):
  # Din's OpenCode plugin runs each of them through `din-agent-cpu run`, and
  # `lowcpu` is the same for any other command, in a Terminal or another
  # agent's. Settings → Assistant and `din assistant cpu` choose with `set`
  # (electron/agent-cpu.mts).
  din-agent-cpu = pkgs.writeShellApplication {
    name = "din-agent-cpu";
    runtimeInputs = with pkgs; [ coreutils gawk util-linux systemd ];
    text = builtins.readFile ./din-agent-cpu.sh;
  };
  lowcpu = pkgs.writeShellScriptBin "lowcpu" ''
    exec ${din-agent-cpu}/bin/din-agent-cpu run "$@"
  '';

  # Din's layout switcher owns Ctrl+Space. Keep the dedicated IME's profile
  # separate from any Fcitx settings for other desktops. A password field
  # (text-input-v3's purpose, a sudo or nostrd prompt) gets the plain jp
  # layout, never Mozc, so no password lands in Mozc's learned history:
  # fcitx5's default, said here so it stays so.
  japanese-ime-defaults = pkgs.runCommand "din-japanese-ime-defaults" { } ''
    mkdir -p "$out/fcitx5"
    cat > "$out/fcitx5/profile" <<'EOF'
    [Groups/0]
    Name=Japanese
    Default Layout=jp
    DefaultIM=mozc

    [Groups/0/Items/0]
    Name=keyboard-jp

    [Groups/0/Items/1]
    Name=mozc

    [GroupOrder]
    0=Japanese
    EOF
    cat > "$out/fcitx5/config" <<'EOF'
    [Behavior]
    ActiveByDefault=True
    ShowInputMethodInformation=False
    AllowInputMethodForPassword=False

    [Hotkey/TriggerKeys]
    0=Zenkaku_Hankaku

    [Hotkey/AltTriggerKeys]
    0=
    EOF
  '';
  japanese-ime = pkgs.writeShellScript "din-japanese-ime" ''
    ${pkgs.coreutils}/bin/mkdir -p -- "''${XDG_CONFIG_HOME:-$HOME/.config}" || exit
    export XDG_CONFIG_DIRS=${japanese-ime-defaults}
    export SKIP_FCITX_USER_PATH=1
    export FCITX_ADDON_DIRS=${pkgs.fcitx5-mozc}/lib/fcitx5:${pkgs.fcitx5}/lib/fcitx5
    export XDG_DATA_DIRS=${pkgs.fcitx5-mozc}/share:${pkgs.fcitx5}/share:''${XDG_DATA_DIRS:-/run/current-system/sw/share}
    exec ${pkgs.util-linux}/bin/setpriv --inh-caps=-all --ambient-caps=-all \
      ${pkgs.fcitx5}/bin/fcitx5 --ui classicui --disable=dbus,dbusfrontend,xim
  '';

  makeDinLauncher = extraFlags: pkgs.writeShellScriptBin "din" ''
    export PATH=${pkgs.python3}/bin:${pkgs.networkmanager}/bin:${pkgs.brightnessctl}/bin:${pkgs.gammastep}/bin:${pkgs.wireplumber}/bin:${pkgs.pipewire}/bin:${pkgs.pulseaudio}/bin:${pkgs.wlr-randr}/bin:${pkgs.xwayland}/bin:${pkgs.xvfb}/bin:${pkgs.setxkbmap}/bin:${pkgs.glib.bin}/bin:${pkgs.xsettingsd}/bin:${lib.makeBinPath [ pkgs.libarchive pkgs._7zz pkgs.unar pkgs.bubblewrap pkgs.gzip pkgs.xz pkgs.bzip2 pkgs.zstd config.services.printing.package pkgs.poppler-utils pkgs.jmtpfs pkgs.ifuse pkgs.libimobiledevice ]}:/run/wrappers/bin:$PATH:${featuresPath}
    export XKB_CONFIG_ROOT=${pkgs.xkeyboard_config}/share/X11/xkb
    export DIN_COMPOSITOR=${din-compositor}/bin/din-compositor
    export DIN_FD_ADDON=${din-fd}/lib/libdin_fd.so
    export DIN_INSTALLER=${din-installer}/bin/din-install
    export DIN_FLASHER=${din-flasher}/bin/din-flash
    # The running system's, not this Din's: after a switch, Din runs on
    # until it restarts, and sudo allows only the new system's updater
    # (electron/updater.mts resolves it on each call).
    export DIN_UPDATER=/run/current-system/sw/bin/din-update
    export DIN_KEYBOARD=${din-keyboard}/bin/din-keyboard
    export DIN_BOOT_SCREEN=${din-boot-screen}/bin/din-boot-screen
    export DIN_TIME=${din-time}/bin/din-time
    export DIN_HOSTNAME=${din-hostname}/bin/din-hostname
    export DIN_CHARGE_LIMIT=${din-charge-limit}/bin/din-charge-limit
    export DIN_LID=${din-lid}/bin/din-lid
    export DIN_AGENT_CPU=${din-agent-cpu}/bin/din-agent-cpu
    export DIN_TOR=${din-tor}/bin/din-tor
    export DIN_SSH=${din-ssh}/bin/din-ssh
    export DIN_WIFI=${din-wifi}/bin/din-wifi
    export DIN_HOTSPOT=${din-hotspot}/bin/din-hotspot
    export DIN_FIREWALL=${din-firewall}/bin/din-firewall
    export DIN_QUICKSHARE_PYTHON=${quickshare-python}/bin/python3
    export DIN_FWUPDMGR=${config.services.fwupd.package}/bin/fwupdmgr
    export DIN_LOCK=${din-lock}/bin/din-lock
    export DIN_PASSWORD=${din-password}/bin/din-password
    export DIN_ERASE=${din-eraser}/bin/din-erase
    # sudo's askpass helper's script: Din answers the password only to it
    # (electron/askpass.mts).
    export DIN_ASKPASS_SCRIPT=${./din-askpass.py}
    # polkit's authentication agent, which asks for the password in Din
    # when a program asks polkit (pkexec, systemctl…) (electron/polkit-agent.mts).
    export DIN_POLKIT_AGENT=${din-polkit-agent}/bin/din-polkit-agent
    export DIN_DECKMON=${din-deckmon}/bin/deckmon
    # Screen recording (electron/screen-recorder.mts), through din-shell's
    # screencopy, encoded with VA-API.
    export DIN_WF_RECORDER=${pkgs.wf-recorder}/bin/wf-recorder
    # The Assistant's own screen (electron/agent-screen.mts): a headless
    # sway the programs it tests run on, out of sight, its screenshots
    # grim's, its keys sent with libxkbcommon's US keymap
    # (electron/virtual-keyboard.py), and text that isn't ASCII wtype's.
    export DIN_SWAY=${pkgs.sway}/bin/sway
    export DIN_WTYPE=${pkgs.wtype}/bin/wtype
    export DIN_LIBXKBCOMMON=${pkgs.libxkbcommon}/lib/libxkbcommon.so.0
    export DIN_GRIM=${pkgs.grim}/bin/grim
    # Studio (electron/capture.mts): FFmpeg finishes its takes into MP4s and
    # carries its live streams to RTMP, and whisper.cpp's command-line tool
    # transcribes the takes, with dictation's model.
    export DIN_FFMPEG=${pkgs.ffmpeg}/bin/ffmpeg
    # The Web Browser's Download Video (electron/video-download.mts), which
    # joins the video and audio with the FFmpeg above rather than its own.
    export DIN_YTDLP=${pkgs.yt-dlp.override { ffmpegSupport = false; }}/bin/yt-dlp
    # The same yt-dlp's Python module, which tells from a page's address
    # whether it's a video's, for Share's Send as Video.
    export DIN_YTDLP_PYTHON=${pkgs.python3.withPackages (ps: [ (ps.yt-dlp.override { ffmpegSupport = false; }) ])}/bin/python3
    # Torrents (electron/torrents.mts): Transmission's daemon, which Din runs
    # as the user while there are transfers, peers reaching it on
    # torrentPeerPort.
    export DIN_TRANSMISSION=${pkgs.transmission_4}/bin/transmission-daemon
    export DIN_WHISPER_CLI=${featurePart "dictation" "whisper"}/bin/whisper-cli
    export DIN_WHISPER_SERVER=${featurePart "dictation" "whisper"}/bin/whisper-server
    export DIN_WHISPER_MODEL=${featurePart "dictation" "model"}
    # Local models (electron/local-models.mts): Ollama's server.
    export DIN_OLLAMA=${featurePart "local-ai" "ollama"}/bin/ollama
    # Din's voice (electron/speech.mts): din-tts, the feature's sherpa-onnx
    # library it opens, and Kokoro's model.
    export DIN_TTS_HELPER=${din-tts}/bin/din-tts
    export DIN_TTS_LIB=${featurePart "speech" "sherpa"}/lib/libsherpa-onnx-c-api.so
    export DIN_TTS_MODEL=${featurePart "speech" "kokoro"}
    # Pocket TTS, for the user's own voice: the folder its clone-* parts are in.
    export DIN_TTS_CLONE_MODEL=${featuresDir}/speech
    # Silero VAD, for the Assistant on calls (electron/phone-listen.mts).
    export DIN_VAD_HELPER=${din-vad}/bin/din-vad
    export DIN_VAD_MODEL=${featurePart "speech" "vad"}
    # .NET for Windows programs (electron/windows-apps.mts): each
    # architecture's parts, merged into C:\Program Files\dotnet and
    # C:\Program Files (x86)\dotnet, the Desktop one (its unpacked
    # Microsoft.WindowsDesktop.App) in its shared folder.
    export DIN_WINE_DOTNET_X64=${featurePart "windows" "dotnet-x64"}:shared=${featurePart "windows" "dotnet-desktop-x64"}
    export DIN_WINE_DOTNET_X86=${featurePart "windows" "dotnet-x86"}:shared=${featurePart "windows" "dotnet-desktop-x86"}
    # Direct3D on Vulkan for Windows programs (electron/windows-apps.mts):
    # DXVK's 9-11 and vkd3d-proton's 12, linked into the prefix's system32
    # and syswow64.
    export DIN_WINE_DXVK_X64=${featurePart "windows" "dxvk-x64"}/bin
    export DIN_WINE_DXVK_X86=${featurePart "windows" "dxvk-x86"}/bin
    export DIN_WINE_VKD3D_X64=${featurePart "windows" "vkd3d"}/x64
    export DIN_WINE_VKD3D_X86=${featurePart "windows" "vkd3d"}/x86
    export DIN_AIRPLAY_PORTS=${toString airplayPorts.from}-${toString airplayPorts.to}
    export DIN_NOSTRD_SOCKET=/run/nostrd/signer.sock
    # The key Din seals its secrets with (electron/sealing.mts).
    export DIN_DINDAEMON_SOCKET=/run/dindaemon/dindaemon.sock
    # Virtual machines (electron/vms.mts): QEMU, swtpm for their TPMs, and
    # OVMF with Microsoft's Secure Boot keys (OVMF_VARS.ms.fd), for Windows.
    export DIN_QEMU=${featurePart "vms" "qemu"}/bin/qemu-system-x86_64
    export DIN_QEMU_IMG=${featurePart "vms" "qemu"}/bin/qemu-img
    export DIN_SWTPM=${featurePart "vms" "swtpm"}/bin/swtpm
    export DIN_OVMF=${featurePart "vms" "ovmf"}/FV
    # And a Mac's, on this computer's GPU.
    export DIN_QEMU_REIMS=${featurePart "vms" "qemu-reims"}/bin/qemu-system-x86_64
    # Servers (electron/servers.mts): Podman, docker-compose on its API, and
    # for Umbrel apps' scripts (hooks, exports.sh), which run only in a
    # sandbox of Podman's whose root is the store (electron/server-hooks.mts):
    # the programs they use, Docker's command (on the Docker API Din answers
    # them with), yq, and the CA certificates.
    export DIN_PODMAN=${featurePart "containers" "podman"}/bin/podman
    export DIN_DOCKER_COMPOSE=${featurePart "containers" "docker-compose"}/bin/docker-compose
    export DIN_YQ=${featurePart "containers" "yq"}/bin/yq
    export DIN_DOCKER=${featurePart "containers" "docker-cli"}/bin/docker
    export DIN_SERVERS_HOOK_PATH=${lib.makeBinPath (with pkgs; [ bashInteractive coreutils gnused gnugrep gawk findutils diffutils gnutar gzip jq openssl curl ])}
    export DIN_SERVERS_HOOK_CERTS=${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt
    # Games (electron/games.mts): RetroArch and a part per core, found by
    # their names in the feature's folder.
    export DIN_GAMES=${featuresDir}/games
    # Optional features (above, and electron/features.mts).
    export DIN_FEATURES=/etc/dinos/features.json
    export DIN_FEATURES_DIR=${featuresDir}
    # Din is the whole desktop: the session's services (the desktop portal's
    # file chooser) open their windows on its embedded display
    # (electron/native-display.mts).
    export DIN_DESKTOP_SESSION=1
    # WAYLAND_DISPLAY is din-shell, the screen's compositor, which only Din
    # (and what it starts with its own environment, like wlr-randr and
    # gammastep) is told about: clients that guess wayland-0 don't open
    # windows on the screen.
    # Chromium logging into the journal (via din-shell), for diagnosing real hardware.
    export ELECTRON_ENABLE_LOGGING=1
    # Chromium dlopens libva for hardware video decoding (VA-API), and
    # Electron's wrapper doesn't put it on the library path, so without this
    # every video is decoded on the CPU.
    export LD_LIBRARY_PATH=${pkgs.libva-minimal.out}/lib''${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}
    # Running from a USB stick (dinos-live, below), every fsync Chromium does
    # for its cookies and databases can hold it up for seconds, and the
    # desktop with it. There they're skipped: the writes still reach the
    # stick, a few seconds later.
    if [ -e /run/din/live ]; then
      export LD_PRELOAD=${pkgs.libeatmydata}/lib/libeatmydata.so''${LD_PRELOAD:+:$LD_PRELOAD}
    fi
    # On AMD GPUs, ANGLE draws through Vulkan (RADV) instead of its default
    # OpenGL backend on radeonsi, whose shaders page-fault and hang the GPU
    # ring every so often (Strix Point/gfx11.5, Mesa 26.1). Only ANGLE moves:
    # Chromium's own Vulkan compositor (the `Vulkan` feature) doesn't support
    # Wayland. On Electron 43 the DefaultANGLEVulkan/VulkanFromANGLE features
    # leave the GPU process with no GL implementation at all, so it's only
    # --use-angle. DIN_ANGLE_GL=1 keeps the OpenGL backend.
    gpuFlags=()
    if [ "''${DIN_ANGLE_GL:-0}" != 1 ] && ${pkgs.gnugrep}/bin/grep -qx 0x1002 /sys/class/drm/card*/device/vendor 2>/dev/null; then
      gpuFlags=(--use-angle=vulkan)
    fi
    # With two GPUs (a laptop's integrated one and a discrete one beside it),
    # ANGLE takes the discrete one, whatever Mesa lists first, while the
    # screen, din-shell and so Chromium's buffers are on the one the firmware
    # started (boot_vga, as din-shell's primary_gpu has it). ANGLE can't
    # import those buffers on another GPU (VK_ERROR_FEATURE_NOT_PRESENT in
    # DmaBufImageSiblingVkLinux), the GPU process dies three times, and
    # Chromium draws the whole desktop on one core from then on. So Mesa
    # shows Chromium's GPU process the screen's GPU alone (the "!").
    # ANGLE_PREFERRED_DEVICE would do it too, but wants the device's name
    # in full, which only Vulkan knows. Din takes both variables out of its
    # own environment once it's up (electron/main.mts): the GPU process is
    # forked from a zygote that already has them, and games and other apps
    # keep the discrete GPU. Web pages' WebGPU, which runs in the GPU
    # process, is on the screen's GPU too, whatever power it asks for. A
    # MESA_VK_DEVICE_SELECT of the user's is left as it is.
    if [ "''${#gpuFlags[@]}" != 0 ] && [ -z "''${MESA_VK_DEVICE_SELECT:-}" ]; then
      gpus=0
      screenGpu=
      for dev in /sys/class/drm/card*/device; do
        [ -e "$dev/vendor" ] || continue
        gpus=$((gpus + 1))
        bootVga=0
        read -r bootVga 2>/dev/null < "$dev/boot_vga" || true
        if [ "$bootVga" = 1 ]; then screenGpu=$dev; fi
      done
      if [ "$gpus" -gt 1 ] && [ -n "$screenGpu" ] &&
        read -r gpuVendor < "$screenGpu/vendor" && read -r gpuDevice < "$screenGpu/device"; then
        export MESA_VK_DEVICE_SELECT="''${gpuVendor#0x}:''${gpuDevice#0x}!"
        export DIN_VK_DEVICE_PINNED=1
      fi
    fi
    # Web pages' WebGPU work runs on Dawn, which put it on the graphics queue
    # Din draws with, where a page's long compute job held every frame of the
    # desktop until it finished. This Vulkan layer moves Dawn's compute to a
    # compute queue of its own, beside the graphics one, at low priority
    # (native/din-gpu-priority/layer.c); for anything else it passes calls
    # straight through. DIN_GPU_PRIORITY_DISABLE=1 leaves it out.
    export VK_ADD_IMPLICIT_LAYER_PATH=${din-gpu-priority}/share/vulkan/implicit_layer.d''${VK_ADD_IMPLICIT_LAYER_PATH:+:$VK_ADD_IMPLICIT_LAYER_PATH}
    export DIN_GPU_PRIORITY=1
    # pam_systemd gives the session's processes CAP_WAKE_ALARM as an ambient
    # capability (its default for a seat), which everything Din and its
    # Terminal start would inherit. Programs that drop all their capabilities
    # (gnome-keyring-daemon, for one) can't drop an ambient one they never
    # asked for, and abort. Terminals elsewhere are started by the user
    # manager and don't have it; nothing in Din needs it. pam_systemd has no
    # setting for "none" (an empty one means its default).
    exec ${pkgs.util-linux}/bin/setpriv --inh-caps=-all --ambient-caps=-all \
      ${electron-hardened}/bin/electron \
      ${din-app}/share/din/main.mjs \
      --ozone-platform=wayland --enable-wayland-ime --wayland-text-input-version=3 "''${gpuFlags[@]}" ${extraFlags}
  '';
  din-launcher = makeDinLauncher "";

  # Pointer themes for Settings → Appearance → Cursor (electron/cursor.mts).
  # Without any, Chromium and din-shell fall back to the tiny X11 arrow and
  # Chromium's own bitmaps, with no resize cursors at all. A `default` theme
  # points X11 apps and din-shell's own cursor at Capitaine, DinOS's default. Only a
  # few of each family are copied in: all of Bibata is over 300 MB.
  din-cursor-themes = pkgs.runCommand "din-cursor-themes" { } ''
    mkdir -p $out/share/icons/default
    cp -a ${pkgs.bibata-cursors}/share/icons/{Bibata-Modern-Classic,Bibata-Modern-Ice} $out/share/icons/
    cp -a ${pkgs.phinger-cursors}/share/icons/{phinger-cursors-light,phinger-cursors-dark} $out/share/icons/
    cp -a ${pkgs.capitaine-cursors}/share/icons/{capitaine-cursors,capitaine-cursors-white} $out/share/icons/
    printf '[Icon Theme]\nInherits=capitaine-cursors\n' > $out/share/icons/default/index.theme
  '';

  # Icon themes for Settings → Appearance → Icons (electron/icon-theme.mts).
  # "Din" is Din's own look: it holds no icons, so Din keeps its bundled ones
  # and native apps fall through to Adwaita. Other themes the user drops into
  # ~/.local/share/icons show up beside it.
  din-icon-themes = pkgs.runCommand "din-icon-themes" { } ''
    mkdir -p $out/share/icons/Din/scalable/apps
    cat > $out/share/icons/Din/index.theme <<'THEME'
    [Icon Theme]
    Name=Din
    Comment=Din's own icons
    Inherits=Adwaita,hicolor
    Directories=scalable/apps

    [scalable/apps]
    Size=64
    MinSize=8
    MaxSize=512
    Type=Scalable
    Context=Applications
    THEME
  '';

  # The screen: din-compositor's session mode, Din's own compositor
  # (native/din-compositor/src/session), running Din's launcher. It takes
  # XCURSOR_THEME and XCURSOR_SIZE, which this reads from dconf (the
  # GSettings Din's Settings writes, electron/cursor.mts), so the pointer it
  # draws before Din sets its own is the user's. Din inherits them too.
  # `launcher` exists so the QEMU demo can run Din with software rendering.
  makeShellLauncher = launcher: pkgs.writeShellScriptBin "din-shell" ''
    key=/org/gnome/desktop/interface
    theme=$(${pkgs.dconf}/bin/dconf read $key/cursor-theme 2>/dev/null || true)
    theme=''${theme#\'}
    theme=''${theme%\'}
    size=$(${pkgs.dconf}/bin/dconf read $key/cursor-size 2>/dev/null || true)
    size=''${size##* }
    if [ -n "$theme" ]; then export XCURSOR_THEME="$theme"; fi
    case "$size" in
      ""|*[!0-9]*) ;;
      *) export XCURSOR_SIZE="$size" ;;
    esac
    export DIN_JAPANESE_IME=${japanese-ime}
    exec ${din-compositor}/bin/din-compositor session -- ${launcher}/bin/din
  '';
in
{
  # The computer's name, which Settings → About changes (os/din-hostname.sh,
  # electron/hostname.mts): "dinos" until it's renamed. NixOS would keep
  # /etc/hostname in the store, read-only, and point systemd-hostnamed at it
  # there, so it and /etc/machine-info (the name as written, "Din's Laptop")
  # live in /var/lib/din/name instead, which hostnamed may write.
  networking.hostName = "dinos";
  environment.etc.hostname.source = lib.mkForce "/var/lib/din/name/hostname";
  environment.etc."machine-info".source = "/var/lib/din/name/machine-info";
  systemd.services.systemd-hostnamed = {
    environment = {
      SYSTEMD_ETC_HOSTNAME = lib.mkForce "/var/lib/din/name/hostname";
      SYSTEMD_ETC_MACHINE_INFO = lib.mkForce "/var/lib/din/name/machine-info";
    };
    serviceConfig.ReadWritePaths = [ "/var/lib/din/name" ];
  };
  # Before systemd starts, which names the computer from /etc/hostname.
  system.activationScripts.din-hostname = ''
    mkdir -p /var/lib/din/name
    [ -s /var/lib/din/name/hostname ] || echo ${lib.escapeShellArg config.networking.hostName} >/var/lib/din/name/hostname
  '';

  # Which release this is, and the commit it's built from (os/flake.nix), for
  # the updater (os/din-update.sh), which reads them from a system's etc/ -
  # the running one's, and the next boot's.
  environment.etc."din-version".text = version;
  environment.etc."din-revision".text = lib.optionalString (config.system.configurationRevision != null) config.system.configurationRevision;

  # NetworkManager backs Din's WiFi settings panel (nmcli via the
  # Electron wifi bridge). Physical adapters (wired and wireless) are
  # picked up by NetworkManager automatically.
  networking.networkmanager.enable = true;

  # Tor, running from boot so it has connected by the time anyone types an
  # .onion address: Din sends those to its SOCKS port and nothing else, for
  # now (electron/tor.mts, electron/network.mts). The control socket, which
  # the `tor` group may use, tells Din how far Tor has got connecting.
  # Settings → Wi-Fi turns it off by leaving a file behind (os/din-tor.sh),
  # since NixOS's read-only /etc can't disable a unit.
  services.tor = {
    enable = true;
    client.enable = true;
    controlSocket.enable = true;
  };
  systemd.services.tor.unitConfig.ConditionPathExists = "!/var/lib/din/tor-off";

  # GeoClue answers web pages' navigator.geolocation (electron/geolocation.mts):
  # it looks the nearby WiFi networks up in BeaconDB (the module's default
  # provider), and reads a GPS if there is one. Din asks each site in its own
  # prompt and is the user's GeoClue agent itself, in place of the demo one.
  # Din asks it too, to set the time zone while the time is set
  # automatically (electron/datetime.mts).
  services.geoclue2 = {
    enable = true;
    enableDemoAgent = false;
    whitelistedAgents = [ "din" ];
    appConfig.din = {
      isAllowed = true;
      isSystem = true;
    };
  };

  # udisks backs the USB sticks and SD cards Din mounts as they're plugged in
  # and ejects from Files (electron/volumes.mts), under /run/media/din. Din's
  # session has no seat, so udisks would ask for an admin password even for
  # removable media; this lets `din` mount, unlock, unmount and eject it
  # without one.
  # Internal disks still need the password (filesystem-mount-system), and so
  # does unmounting anything Din didn't mount (filesystem-unmount-others):
  # that would include /boot and /home.
  services.udisks2.enable = true;

  # Phones plugged in by USB show up in Files too (electron/phone-usb.mts),
  # mounted with FUSE under $XDG_RUNTIME_DIR/phones: iPhones through usbmuxd,
  # which pairs them once the user taps Trust, and Android phones over MTP,
  # which libmtp's udev rules recognize (ID_MTP_DEVICE) and the rule in
  # extraRules below gives Din's user.
  services.usbmuxd.enable = true;
  # Activate fprintd over D-Bus without enabling fingerprint auth in PAM.
  # Only the root lock helper may use it; enrollment checks the password there.
  services.dbus.packages = [ pkgs.fprintd ];
  security.polkit.extraConfig = ''
    polkit.addRule(function (action, subject) {
      if (action.id.indexOf("net.reactivated.fprint.device.") === 0)
        return subject.user === "root" ? polkit.Result.YES : polkit.Result.NO;
    });

    polkit.addRule(function (action, subject) {
      if (subject.user != "din") return;
      var allowed = [
        "org.freedesktop.udisks2.filesystem-mount",
        "org.freedesktop.udisks2.filesystem-mount-other-seat",
        "org.freedesktop.udisks2.encrypted-unlock",
        "org.freedesktop.udisks2.encrypted-unlock-other-seat",
        "org.freedesktop.udisks2.eject-media",
        "org.freedesktop.udisks2.eject-media-other-seat",
        "org.freedesktop.udisks2.power-off-drive",
        "org.freedesktop.udisks2.power-off-drive-other-seat",
      ];
      if (allowed.indexOf(action.id) >= 0) return polkit.Result.YES;
    });

    // fwupd, below.
    polkit.addRule(function (action, subject) {
      if (subject.user != "din") return;
      var allowed = [
        "org.freedesktop.fwupd.get-remotes",
        "org.freedesktop.fwupd.refresh-remote",
        "org.freedesktop.fwupd.update-internal-trusted",
        "org.freedesktop.fwupd.update-hotplug-trusted",
        "org.freedesktop.fwupd.clear-results",
      ];
      if (allowed.indexOf(action.id) >= 0) return polkit.Result.YES;
    });
  '';

  # Firmware updates from LVFS, for Settings → About (electron/firmware.mts):
  # the computer's own firmware (UEFI capsules, staged on /boot and applied
  # by the next restart) and its devices'. fwupd-refresh's timer keeps the
  # list of releases current. As with udisks, the seatless session would be
  # asked for an admin password; the polkit rule above lets `din` install
  # firmware that LVFS signed, and nothing else: local or unsigned files,
  # downgrades and fwupd's settings still need one. Secure Boot is off
  # wherever DinOS boots (its systemd-boot is unsigned), so fwupd's unsigned
  # EFI updater boots too.
  services.fwupd.enable = true;

  # Printing that needs no setup (electron/printing.mts). Avahi finds
  # printers on the network, ipp-usb puts USB printers that speak IPP (most
  # made since about 2015) there too, and CUPS lists both and makes a
  # driverless queue the first time one is used - so a printer shows up in
  # Din's print dialog as soon as it's on. Din then keeps that queue
  # (/var/lib/cups/printers.conf), so it's there after a restart. Older USB
  # printers need a driver;
  # Settings → Printers adds them with the best of gutenprint's and
  # brlaser's. `din` administers printers without a password because it's in
  # `wheel` (CUPS's SystemGroup). cups-browsed isn't needed for any of this
  # and has had remote holes, so it's off; nothing is shared. A printer that
  # can't be reached (asleep, off) keeps its job and tries again, rather than
  # CUPS's default of stopping the printer until someone starts it.
  services.printing = {
    enable = true;
    browsed.enable = false;
    drivers = [ pkgs.gutenprint pkgs.brlaser ];
    extraConf = ''
      ErrorPolicy retry-job
    '';
  };
  # CUPS ships a "Manage Printing" entry that opens its web admin page.
  # Settings → Printers is how Din manages printers, so keep it out of Apps.
  environment.extraSetup = ''
    rm -f $out/share/applications/cups.desktop
  '';
  services.ipp-usb.enable = true;
  services.avahi = {
    enable = true;
    nssmdns4 = true;
    # The computer's name as it is, which Settings → About changes, not the
    # "dinos" NixOS would write into avahi-daemon.conf: empty leaves it out.
    hostName = "";
  };
  # Remote login over SSH, on port 22 (the firewall lets it in, but not from
  # Quick Share's hotspot, whose table drops it first). Off until the user
  # turns it on in Settings → Firewall, which leaves a file behind
  # (os/din-ssh.sh): Tor's switch the other way round, since NixOS's
  # read-only /etc can't enable a unit either. Keys only: a password
  # guessed over the network would sign as the user through nostrd, and an
  # install without encryption has no password at all. Log in as `din` with
  # a key in ~/.ssh/authorized_keys; never as root.
  services.openssh = {
    enable = true;
    settings = {
      PasswordAuthentication = false;
      KbdInteractiveAuthentication = false;
      PermitRootLogin = "no";
    };
  };
  systemd.services.sshd.unitConfig.ConditionPathExists = "/var/lib/din/ssh-on";
  # Quick Share's port (PORT in electron/quickshare.mts), for a phone
  # sharing over Bluetooth that moves to the hotspot. Nothing listens on it
  # unless one of the user's phones has opened its share sheet.
  #
  # LocalSend (localsend.org), the file sharing app on every platform, on
  # 53317: its HTTP server, and the multicast its devices find each other
  # with (allowedUDPPorts, below). Without them other devices can't send to
  # this computer, and mostly can't see it. Nothing listens unless the user
  # runs it, and it asks before it takes a file unless the user has turned
  # on its Quick Save.
  #
  # Torrents' peer port (torrentPeerPort), on which nothing listens unless
  # Din's Transmission is running for transfers the user added.
  networking.firewall.allowedTCPPorts = [ 47331 localSendPort torrentPeerPort ];
  # The ports the user lets in in Settings → Firewall (os/din-firewall.sh):
  # a chain of their own, ahead of the refusal that ends nixos-fw, filled
  # from what's saved each time the firewall starts or reloads. They stay
  # off the hotspot, whose table drops them first (below). A firewall whose
  # start fails stops altogether, letting everything in, so a failure here
  # leaves just the user's ports shut.
  networking.firewall.extraCommands = ''
    ip46tables -N din-fw 2>/dev/null || true
    ip46tables -A nixos-fw -j din-fw
    ${din-firewall}/bin/din-firewall apply || echo "din-firewall: the ports let in in Settings → Firewall weren't" >&2
  '';
  networking.firewall.extraStopCommands = ''
    ip46tables -F din-fw 2>/dev/null || true
    ip46tables -X din-fw 2>/dev/null || true
  '';
  # The hotspot a phone sharing over Bluetooth moves to (din-hotspot,
  # electron/quickshare-hotspot.mts): NetworkManager's DHCP and DNS for it.
  networking.firewall.interfaces.dinqs0.allowedUDPPorts = [ 53 67 ];
  # Nothing else on it: NetworkManager's shared mode routes a network it
  # hosts onto the computer's own (forwarding, NAT), and the ports open on
  # every interface (AirPlay's, mDNS) would be open there too. A table of its
  # own, ahead of the firewall's, whose drops stand whatever it accepts.
  systemd.services.din-hotspot-firewall = {
    description = "Keep Quick Share's hotspot off the computer's network";
    wantedBy = [ "multi-user.target" ];
    before = [ "NetworkManager.service" ];
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
      ExecStart = "${pkgs.nftables}/bin/nft -f ${pkgs.writeText "din-hotspot.nft" ''
        table inet din-hotspot
        delete table inet din-hotspot
        table inet din-hotspot {
          chain forward {
            type filter hook forward priority filter - 1; policy accept;
            iifname "dinqs0" drop
            oifname "dinqs0" drop
          }
          chain input {
            type filter hook input priority filter - 1; policy accept;
            iifname != "dinqs0" accept
            ct state established,related accept
            tcp dport 47331 accept
            udp dport { 53, 67 } accept
            tcp dport 53 accept
            drop
          }
        }
      ''}";
      ExecStop = "${pkgs.nftables}/bin/nft delete table inet din-hotspot";
    };
  };

  # The user Din runs as. `networkmanager` group membership lets the
  # WiFi settings panel control connections without polkit prompts; `video`
  # lets the brightness bridge write the backlight (via brightnessctl's udev
  # rules below) without root; `audio` grants access to the sound devices the
  # PipeWire sound bridge drives. Not `input`: that reads (and writes)
  # every keyboard and mouse, so any program of the user's could log the
  # passwords typed into Din's sudo prompt or the lock screen. din-shell has
  # the keys Chromium can't name and tells Din (hotkeys.rs); the Magic
  # Mouse's touches and the mic-mute LED have udev rules of their own
  # (below); controllers are the seat's (uaccess). `wheel` gives the
  # developer the machine: sudo, behind the user's approval (below).
  # The uid is pinned because this user used to be called `web`: installed
  # machines keep owning their home directory across the rename. `tor` lets
  # Din ask Tor, through its control socket, how far it has got connecting.
  # Lingering keeps the user's systemd running from boot to shutdown, not
  # just while Din's session is, so what runs there goes on while Din
  # restarts or nobody's signed in: the Servers app's servers, which start
  # with the computer (electron/servers.mts), and virtual machines.
  users.users.din = {
    isNormalUser = true;
    uid = 1000;
    description = "Din desktop user";
    extraGroups = [ "wheel" "networkmanager" "video" "audio" "tor" ];
    shell = pkgs.zsh;
    linger = true;
  };

  # sudo asks the user before it runs anything as root. Otherwise anything
  # the user runs could become root and read the keys out of nostrd. Din's
  # own helpers run without asking; each takes only the commands it means to.
  #
  # It asks to approve the command in Din, with a click: in the Assistant's
  # conversation for the agent's commands, else from a notification, or in
  # Din's dialog at once for one with a terminal, typed in Din's Terminal
  # too (din-password's `sudo check`, in sudo's PAM stack below).
  # Unanswered, denied in a terminal, or with no Din to ask (the text
  # console, SSH), it asks for the computer's password: `din`'s, which the
  # Installer sets to the disk's when it encrypts (os/din-install.sh).
  #
  # Where `din` has no password - the live stick, an install without
  # encryption - there's nothing to ask for, so sudo doesn't: din-sudo puts a
  # rule saying so under /run at boot.
  #
  # Settings → Password can have it ask for the password instead, or not ask
  # at all: din-password keeps /var/lib/din/sudo-password, or puts a rule in
  # /var/lib/din/sudoers.d, after checking the password for either looser one.
  #
  # Without a terminal to type the password on, sudo asks for it in Din
  # (din-askpass), where approvals are asked.
  #
  # /etc/sudoers.d is for the computer's own rules, as on other distros.
  security.sudo.extraRules = [{
    users = [ "din" ];
    commands = map (command: { inherit command; options = [ "NOPASSWD" ]; }) [
      "${din-installer}/bin/din-install"
      # Only removable drives, with nothing on them in use (it checks).
      "${din-flasher}/bin/din-flash"
      # Not `source` or `local`: choosing what's built is choosing what runs
      # as root.
      "${din-updater}/bin/din-update status"
      "${din-updater}/bin/din-update start"
      # The branch already followed, built over the user's own changes.
      "${din-updater}/bin/din-update replace"
      "${din-updater}/bin/din-update auto on"
      "${din-updater}/bin/din-update auto off"
      # The system the next boot starts anyway, and Din restarting.
      "${din-updater}/bin/din-update apply"
      "${din-updater}/bin/din-update restart-din"
      "${din-keyboard}/bin/din-keyboard"
      "${din-boot-screen}/bin/din-boot-screen"
      "${din-time}/bin/din-time"
      "${din-hostname}/bin/din-hostname"
      # Only where charging stops, which UPower lets the session switch on
      # and off anyway.
      "${din-charge-limit}/bin/din-charge-limit"
      # Only whether closing the lid sleeps; Din locks the screen either way.
      "${din-lid}/bin/din-lid set *"
      "${din-tor}/bin/din-tor"
      # Settings → Firewall → Remote Login: keys only, which only `din` (or
      # root) can put in its authorized_keys.
      "${din-ssh}/bin/din-ssh"
      "${din-wifi}/bin/din-wifi reset"
      "${din-hotspot}/bin/din-hotspot up"
      "${din-hotspot}/bin/din-hotspot down"
      # Settings → Firewall. What it opens is only reachable by what's
      # listening there, which the user's programs could be anyway.
      "${din-firewall}/bin/din-firewall"
      "${din-lock}/bin/din-lock start"
      "${din-lock}/bin/din-lock status"
      "${din-lock}/bin/din-lock fingerprint-status"
      "${din-lock}/bin/din-lock fingerprint-enroll *"
      "${din-lock}/bin/din-lock fingerprint-remove *"
      "${din-lock}/bin/din-lock fingerprint-enable"
      "${din-lock}/bin/din-lock fingerprint-disable"
      # It checks the old password itself.
      "${din-password}/bin/din-password change"
      # Only on an erased computer with no password yet.
      "${din-password}/bin/din-password setup"
      # Whether a password is the computer's (Passwords' setup), which
      # `change` would tell anyway.
      "${din-password}/bin/din-password check"
      "${din-password}/bin/din-password sudo status"
      "${din-password}/bin/din-password sudo approve"
      "${din-password}/bin/din-password sudo password"
      "${din-password}/bin/din-password sudo skip"
      "${din-password}/bin/din-password sudo grant"
      "${din-password}/bin/din-password sudo revoke"
      # It checks the password itself.
      "${din-eraser}/bin/din-erase status"
      "${din-eraser}/bin/din-erase start"
    ];
  }];
  # sudo finds commands only where root's own programs are: on the user's
  # PATH (~/.cargo/bin, ~/.opencode/bin, ~/.nix-profile/bin) a `sudo foo`
  # the user approved could run a foo any program of theirs put there.
  security.sudo.extraConfig = ''
    Defaults secure_path="/run/wrappers/bin:/run/current-system/sw/bin:/nix/var/nix/profiles/default/bin"
    @includedir /run/din/sudoers.d
    @includedir /var/lib/din/sudoers.d
    @includedir /etc/sudoers.d
  '';
  environment.etc."sudo.conf".text = ''
    Path askpass ${din-askpass}/bin/din-askpass
  '';
  systemd.tmpfiles.settings."10-din-sudo" = {
    "/run/din/sudoers.d".d = {
      mode = "0750";
      user = "root";
      group = "root";
    };
    "/var/lib/din/sudoers.d".d = {
      mode = "0750";
      user = "root";
      group = "root";
    };
    "/run/din/sudo-grants".d = {
      mode = "0700";
      user = "root";
      group = "root";
    };
    "/etc/sudoers.d".d = {
      mode = "0750";
      user = "root";
      group = "root";
    };
  };
  # Before the password, as root, din-password lets through what Din
  # approves, and an Assistant conversation allowed once ("Allow for this
  # conversation") while its server runs. In a terminal, what it prints (that
  # it's waiting on Din) is shown there.
  security.pam.services.sudo.rules.auth.din-check = {
    order = config.security.pam.services.sudo.rules.auth.unix.order - 10;
    control = "sufficient";
    modulePath = "${config.security.pam.package}/lib/security/pam_exec.so";
    args = [ "quiet" "stdout" "seteuid" "${pkgs.writeShellScript "din-sudo-check" ''
      export PATH=${pkgs.systemd}/bin
      exec ${pkgs.python3}/bin/python3 -I ${./din-password.py} sudo check
    ''}" ];
  };
  systemd.services.din-sudo = {
    description = "Let sudo skip the password when din has none";
    wantedBy = [ "multi-user.target" ];
    after = [ "systemd-tmpfiles-setup.service" ];
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
    };
    script = ''
      rule=/run/din/sudoers.d/no-password
      hash=$(${pkgs.gawk}/bin/awk -F: '$1 == "din" { print $2 }' /etc/shadow)
      case $hash in
        "" | "!"* | "*"*)
          echo 'din ALL=(ALL:ALL) NOPASSWD: ALL' > "$rule.tmp"
          chmod 0440 "$rule.tmp"
          mv "$rule.tmp" "$rule"
          ;;
        *) rm -f "$rule" ;;
      esac
    '';
  };

  # nostrd, the signer daemon: it holds the Nostr account keys as its own
  # user, out of reach of everything `din` runs, and Din signs through it
  # (electron/nostrd.mts). Its password is the disk's (os/din-install.sh), so
  # the passphrase that unlocks the disk at boot unlocks it too.
  #
  # Din is its approver: any other program of `din`'s (ngit, nak, a script
  # the Assistant runs) has to be allowed in Din before nostrd signs,
  # encrypts or decrypts for it. nostrd takes only Din's main process, the
  # one child of din-shell's compositor, as the approver
  # (electron/nostrd-approval.mts).
  services.nostrd = {
    enable = true;
    users = [ "din" ];
    unlockWithDiskPassword = true;
    approverUnit = "din-shell.service";
  };

  # dindaemon: the key Din seals its secrets with (Mail's passwords, the
  # bunker's keys, phone pairings, stream keys, Passwords' vault key), as its
  # own user, given only to Din's main process, the one child of din-shell's
  # compositor (os/dindaemon.py, electron/sealing.mts). Sealed with the login
  # keyring instead, they'd open for anything `din` runs.
  users.users.dindaemon = {
    isSystemUser = true;
    group = "dindaemon";
  };
  users.groups.dindaemon = { };
  systemd.services.dindaemon = {
    description = "The key Din seals its secrets with";
    wantedBy = [ "multi-user.target" ];
    serviceConfig = {
      User = "dindaemon";
      Group = "dindaemon";
      ExecStart = lib.escapeShellArgs [
        "${pkgs.python3}/bin/python3" "-I" "${./dindaemon.py}"
        "--user" "din"
        "--unit" "din-shell.service"
        "--systemctl" "${config.systemd.package}/bin/systemctl"
        "--state-dir" "/var/lib/dindaemon"
        "--socket" "/run/dindaemon/dindaemon.sock"
      ];
      Restart = "on-failure";
      StateDirectory = "dindaemon";
      StateDirectoryMode = "0700";
      RuntimeDirectory = "dindaemon";
      RuntimeDirectoryMode = "0755";
      UMask = "0077";
      LimitCORE = 0;
      NoNewPrivileges = true;
      PrivateNetwork = true;
      PrivateTmp = true;
      PrivateDevices = true;
      ProtectSystem = "strict";
      ProtectHome = true;
      ProtectKernelTunables = true;
      ProtectKernelModules = true;
      ProtectControlGroups = true;
      # Telling Din's main process from the rest takes reading `din`'s
      # /proc/<pid>/stat.
      ProtectProc = "default";
      RestrictAddressFamilies = [ "AF_UNIX" ];
      RestrictNamespaces = true;
      LockPersonality = true;
      SystemCallFilter = [ "@system-service" ];
      SystemCallArchitectures = "native";
    };
  };

  # Din Drive: the encrypted drive on Nostr and Blossom, mounted at ~/Drive
  # by a user service once Settings → Drive has set it up (`din-drive init`).
  # It signs and decrypts through nostrd, so it never holds the keys.
  services.din-drive = {
    enable = true;
    users = [ "din" ];
  };

  # The login keyring (the Secret Service most Linux apps keep passwords and
  # tokens in), with the computer's password, as on any desktop. There's no
  # login screen for pam_gnome_keyring to take the password from, so it comes
  # from the boot screen like nostrd's: this reads the passphrase cached in
  # root's keyring and unlocks `din`'s keyring with it, creating it the first
  # time. nostrd-unlock, after it, removes the cached copy. Without a password
  # (the live stick, a plain disk) the keyring has none either. With one but
  # nothing cached, it stays locked until an app asks to unlock it.
  # din-password keeps the keyring's password in step with the others;
  # `din-keyring change` re-keys a keyring brought from another computer.
  services.gnome.gnome-keyring.enable = true;
  systemd.services.din-keyring-unlock = {
    description = "Unlock the login keyring with the disk passphrase";
    wantedBy = [ "multi-user.target" ];
    wants = [ "user@${toString config.users.users.din.uid}.service" ];
    after = [ "user@${toString config.users.users.din.uid}.service" ];
    before = [ "nostrd-unlock.service" ];
    path = [ pkgs.keyutils pkgs.gawk din-keyring ];
    serviceConfig = {
      Type = "oneshot";
      # See nostrd-unlock: reading the cached key takes root's user keyring.
      KeyringMode = "shared";
    };
    script = ''
      if id=$(keyctl search @u user cryptsetup 2>/dev/null); then
        keyctl pipe "$id" | din-keyring unlock || true
        exit 0
      fi
      hash=$(awk -F: '$1 == "din" { print $2 }' /etc/shadow)
      case $hash in
        "" | "!"* | "*"*) din-keyring unlock </dev/null || true ;;
      esac
    '';
  };

  # gpg, for signing commits. The passphrase prompt is GNOME's (gcr's
  # prompter, which the keyring brings), a GTK window that opens on Din's
  # desktop like any native app; a terminal prompt would never reach anyone
  # when git runs without a terminal, as coding agents do. Not Qt's: that
  # took Qt 6, some 290 MB, for this one window.
  # Keys whose passphrase is the computer's password don't ask at all: like
  # the keyring, they're unlocked at boot with the boot screen's passphrase
  # (os/din-gpg.py), and stay unlocked until gpg-agent stops.
  programs.gnupg.agent = {
    enable = true;
    pinentryPackage = pkgs.pinentry-gnome3;
    settings.allow-preset-passphrase = "";
    # gpg-agent forgets every passphrase this long after it's cached, preset
    # ones too: by default two hours, after which signing asked again. There's
    # no "never", so it's 2^32-1 seconds (136 years), and the boot's unlock
    # lasts until shutdown. Not ULONG_MAX: gpg-agent checks created + ttl <
    # now, which wraps and would expire everything at once. One typed in the
    # prompt still goes after 10 minutes unused (default-cache-ttl).
    settings.max-cache-ttl = 4294967295;
  };
  systemd.services.din-gpg-unlock = {
    description = "Unlock GPG keys with the disk passphrase";
    wantedBy = [ "multi-user.target" ];
    wants = [ "user@${toString config.users.users.din.uid}.service" ];
    after = [ "user@${toString config.users.users.din.uid}.service" ];
    before = [ "nostrd-unlock.service" ];
    path = [ pkgs.keyutils din-gpg ];
    serviceConfig = {
      Type = "oneshot";
      # See nostrd-unlock: reading the cached key takes root's user keyring.
      KeyringMode = "shared";
    };
    script = ''
      if id=$(keyctl search @u user cryptsetup 2>/dev/null); then
        keyctl pipe "$id" | din-gpg unlock || true
      fi
    '';
  };

  # zsh is the login shell, so it's what the Terminal app opens, dressed in
  # oh-my-zsh's jtriley theme. The empty ~/.zshrc keeps zsh's first-run
  # configuration wizard from appearing.
  programs.zsh = {
    enable = true;
    autosuggestions.enable = true;
    syntaxHighlighting.enable = true;
    ohMyZsh = {
      enable = true;
      theme = "jtriley";
      plugins = [ "git" ];
    };
  };
  systemd.tmpfiles.rules = [ "f /home/din/.zshrc 0644 din users -" ];

  # Desktop, Documents, Downloads, Music, Pictures, Videos, ... in the home
  # directory, and ~/.config/user-dirs.dirs naming them for other apps.
  # xdg-user-dirs' unit waits for a graphical session target that din-shell never
  # reaches, so it runs at login instead.
  systemd.packages = [ pkgs.xdg-user-dirs pkgs.fprintd ];
  systemd.user.services.xdg-user-dirs.wantedBy = [ "default.target" ];

  # brightnessctl ships udev rules that grant the `video` group write access to
  # /sys/class/backlight, so the Settings brightness panel works unprivileged.
  #
  # The second gives the logged-in user USB CD/DVD drives themselves, so apps
  # can drive one directly (WebUSB through libusb) rather than through
  # /dev/sr0. It matches ATAPI over Bulk-Only Transport (interface 08:02:50),
  # which a USB stick or disk (subclass 06) never is. It has to sort before
  # 73-seat-late.rules, which turns the `uaccess` tag into an ACL, so it can't
  # go in extraRules (99-local.rules).
  #
  # The third keeps Quick Share's hotspot interface (os/din-hotspot.sh) from
  # restarting wpa_supplicant as it comes and goes, which drops the
  # computer's own Wi-Fi connection: NixOS's wpa_supplicant rule in
  # 99-local.rules does that for any Wi-Fi interface, and NetworkManager,
  # which tells wpa_supplicant about interfaces itself, doesn't need it. Its
  # `:=` makes the list just `true`, finally, so the later rule can't add to
  # it.
  services.udev.packages = [
    pkgs.libfprint
    pkgs.brightnessctl
    # Game controllers' raw HID nodes (below).
    gameDeviceRules
    steamDeviceRules
    libmtpUdevRules
    # Trezor hardware wallets, for Wallet (electron/trezor.mts reaches them by WebUSB).
    pkgs.trezor-udev-rules
    (pkgs.writeTextDir "lib/udev/rules.d/70-usb-optical-drives.rules" ''
      SUBSYSTEM=="usb", ENV{DEVTYPE}=="usb_device", ENV{ID_USB_INTERFACES}=="*:080250:*", TAG+="uaccess"
    '')
    (pkgs.writeTextDir "lib/udev/rules.d/98-din-hotspot.rules" ''
      ACTION=="add|remove", SUBSYSTEM=="net", KERNEL=="dinqs0", RUN:="${pkgs.coreutils}/bin/true"
    '')
  ];

  # Game controllers, for the Games app and anything else that plays: the
  # kernel's own drivers (xpad, hid-playstation, hid-nintendo) handle
  # Xbox, PlayStation and Switch pads by USB and Bluetooth, and these
  # rules give the logged-in user what they need beyond evdev, which
  # systemd's uaccess already gives them for joysticks: the raw HID nodes of Valve's controllers,
  # Switch Pro and Joy-Cons, 8BitDo's and others (game-devices-udev-rules
  # and steam-devices-udev-rules, in services.udev.packages above), so SDL
  # sees their gyros, rumble and LEDs.
  #
  # Not /dev/uinput, which both sets of rules also give the logged-in user,
  # for Steam Input's virtual controllers (and which NixOS's
  # hardware.steam-hardware, these rules' module, would bring). A device
  # made there is input like any other to din-shell, so whatever had it
  # could type and click as the user: answer Din's prompts, or open
  # Passwords and copy what's in it. Every program of the user's would have
  # it, not Steam alone, so nothing does (withoutUinput) until Steam runs
  # as a user of its own; Steam Input's virtual controllers and
  # controller-to-keyboard mappings don't work meanwhile.
  #
  # The rules only keep the ACL from being made at boot. A system switched
  # to without a reboot has it already, and udev's record of the static
  # node's tag, from which logind would make it again: this takes both away
  # once the new rules are read.
  systemd.services.din-no-uinput = {
    description = "Take /dev/uinput from the logged-in user";
    wantedBy = [ "multi-user.target" ];
    after = [ "systemd-udevd.service" "systemd-udev-trigger.service" ];
    restartTriggers = [ steamDeviceRules gameDeviceRules ];
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
    };
    script = ''
      ${pkgs.systemd}/bin/udevadm control --reload
      rm -f /run/udev/static_node-tags/uaccess/uinput
      if [ -e /sys/devices/virtual/misc/uinput ]; then
        ${pkgs.systemd}/bin/udevadm trigger --action=change --settle /sys/devices/virtual/misc/uinput
      fi
      if [ -e /dev/uinput ]; then
        ${pkgs.acl}/bin/setfacl -b /dev/uinput
      fi
    '';
  };

  # Power profiles for Settings → Power (net.hadess.PowerProfiles over D-Bus,
  # electron/main.mts): power-saver / balanced / performance set the CPU's
  # energy preference and the firmware's platform profile (power limits and
  # fans). Its GPU actions (panel power savings, DPM) are off by default, so
  # the GPU and panel are left alone. UPower tells it when the computer is on
  # battery, so balanced leans toward saving power then.
  #
  # UPower also acts when the battery runs out: at 4% it puts the computer
  # into hybrid sleep, or hibernates it, or (where neither can be done, as
  # on an unencrypted disk with no swap to hibernate to) shuts it down
  # cleanly. 4% rather than its default 2%, since a worn battery's last
  # percent or two often isn't there, and the computer would just die. Din
  # warns before then (src/lib/session/services/batteryWarning.ts), at
  # 20%, and at 10% and 5% with a warning that stays up.
  services.power-profiles-daemon.enable = true;
  services.upower = {
    enable = true;
    percentageLow = 20;
    percentageCritical = 10;
    percentageAction = 4;
    criticalPowerAction = "HybridSleep";
  };

  # Let a docked USB keyboard/mouse wake the machine from suspend. Laptops arm
  # only the lid switch as a wake source by default, so when docked (lid shut)
  # and asleep, bumping an external mouse does nothing - you have to crack the
  # lid to wake it. Marking USB devices and their host controllers wake-capable
  # arms them as ACPI wake sources: the `usb` rule covers the input devices and
  # hubs (devices only: their interfaces have no power/wakeup), and the `pci` rule (class 0x0c03xx = USB controllers: xHCI/EHCI/etc.)
  # enables the controller's GPE so a wake actually propagates. Harmless where
  # unsupported - the attribute just won't exist. `add|change` so it applies on
  # both cold-plug and hot-plug (e.g. plugging into the dock while running).
  #
  # The next rule names the ESP the boot loader ran from /dev/disk/dinos-esp
  # (for /boot, below). systemd's by-designator/esp is the first ESP on the
  # disk, which next to Windows is Windows'.
  #
  # The next remaps keys the way hwdb does, from the file din-keyboard
  # writes when the layout needs it (os/din-keyboard.sh).
  #
  # The next gives `din` the Android phones libmtp's rules (69-libmtp.rules)
  # found speaking MTP, for jmtpfs (electron/phone-usb.mts).
  #
  # The next pairs a Magic Mouse, Keyboard or Trackpad plugged in by USB
  # (din-apple-pair@, below), for each of an Apple USB device's HID
  # interfaces: the helper finds the one that answers.
  #
  # The next lets `din` read a Magic Mouse's event device, for din-shell to
  # scroll from its fingers, which libinput ignores
  # (native/din-compositor/src/session/magic_mouse.rs). Read only: writing
  # to it would click for the user. Just this mouse, never a keyboard,
  # which is why `din` isn't in `input`.
  #
  # The last gives the mic-mute key's LED to `video`, for Din to light from
  # the microphone's mute (electron/main.mts), in place of brightnessctl's
  # `input`, which every LED has.
  services.udev.extraRules = ''
    ACTION=="add|change", SUBSYSTEM=="usb", ENV{DEVTYPE}=="usb_device", ATTR{power/wakeup}="enabled"
    ACTION=="add|change", SUBSYSTEM=="pci", ATTR{class}=="0x0c03*", ATTR{power/wakeup}="enabled"
    SUBSYSTEM=="block", ENV{DEVTYPE}=="partition", ENV{ID_PART_ENTRY_TYPE}=="c12a7328-f81f-11d2-ba4b-00a0c93ec93b", PROGRAM="${isBootedEsp} $env{ID_PART_ENTRY_UUID}", SYMLINK+="disk/dinos-esp"
    ACTION!="remove", SUBSYSTEM=="input", KERNEL=="event*", ENV{ID_INPUT_KEYBOARD}=="1", TEST=="/var/lib/din/keyboard-remap", IMPORT{file}="/var/lib/din/keyboard-remap", IMPORT{builtin}="keyboard"
    ACTION!="remove", SUBSYSTEM=="usb", ENV{DEVTYPE}=="usb_device", ENV{ID_MTP_DEVICE}=="1", OWNER="din", MODE="0660"
    ACTION=="add", SUBSYSTEM=="hidraw", SUBSYSTEMS=="usb", ATTRS{idVendor}=="05ac", TAG+="systemd", ENV{SYSTEMD_WANTS}+="din-apple-pair@%k.service"
    ACTION=="add", SUBSYSTEM=="input", KERNEL=="event*", ATTRS{id/vendor}=="004c|05ac", ATTRS{id/product}=="030d|0269|0323", RUN+="${pkgs.acl}/bin/setfacl -m u:din:r $devnode"
    ACTION=="add", SUBSYSTEM=="leds", KERNEL=="*::micmute", RUN+="${pkgs.coreutils}/bin/chgrp video /sys/class/leds/%k/brightness"
    # Framework's LED Matrix modules (Framework Laptop 16): the user may drive them over USB serial, at /dev/din-led-matrix-<port>.
    ACTION=="add|change", SUBSYSTEM=="tty", KERNEL=="ttyACM*", ATTRS{idVendor}=="32ac", ATTRS{idProduct}=="0020", ENV{ID_PATH}=="?*", SYMLINK+="din-led-matrix-$env{ID_PATH}", RUN+="${pkgs.acl}/bin/setfacl -m u:din:rw $devnode"
    # Where the battery's charge limit stops charging, chosen in Settings (os/din-charge-limit.sh), over its hwdb's: UPower reads CHARGE_LIMIT.
    ACTION!="remove", SUBSYSTEM=="power_supply", ATTR{type}=="Battery", TEST=="/var/lib/din/charge-limit", IMPORT{file}="/var/lib/din/charge-limit"
  '';

  # Pairs the Apple accessory on /dev/%I over Bluetooth (os/din-apple-pair.py)
  # while it's plugged in, and connects it when it's unplugged: the unit is
  # bound to the device, so it stops then. Not ordered after bluetooth.service,
  # which the helper restarts; it waits for the adapter itself.
  systemd.services."din-apple-pair@" = {
    description = "Pair the Apple accessory on %I over Bluetooth";
    bindsTo = [ "dev-%i.device" ];
    after = [ "dev-%i.device" ];
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
      ExecStart = "${din-apple-pair}/bin/din-apple-pair pair %I";
      ExecStop = "${din-apple-pair}/bin/din-apple-pair connect %I";
    };
  };

  # din-shell: Din on the screen. This is the entire graphical stack - no
  # X11, no display manager, no desktop: Din's own compositor (see
  # makeShellLauncher) on tty1, running Din. With several monitors, Din's one
  # window covers them all, and Din lays itself out per monitor from there.
  # Ctrl+Alt+Fn reaches a text login on another VT when Din hangs.
  #
  # The unit logs `din` in the way a getty would, with a PAM session that
  # gives it a logind session on the seat, which its compositor takes the
  # GPU and input devices through.
  systemd.services.din-shell = {
    description = "Din, on the screen";
    after = [
      "systemd-user-sessions.service"
      "plymouth-start.service"
      "plymouth-quit.service"
      "systemd-logind.service"
      "getty@tty1.service"
      "dindaemon.service"
    ];
    before = [ "graphical.target" ];
    wants = [ "dbus.socket" "systemd-logind.service" "plymouth-quit.service" "dindaemon.service" ];
    wantedBy = [ "graphical.target" ];
    conflicts = [ "getty@tty1.service" ];
    # A system switch must never restart it: that's Din, and everything in
    # it. A new Din waits for Din to restart (Settings → About offers it:
    # os/din-update.sh's `restart-din`).
    restartIfChanged = false;
    unitConfig = {
      ConditionPathExists = "/dev/tty1";
      # A GPU whose driver isn't in the initrd (amdgpu, i915 and xe are) gets
      # it after the disk unlocks, and the compositor can start before it
      # has: it finds no GPU and exits. It tries again until the driver is
      # there.
      StartLimitIntervalSec = 60;
      StartLimitBurst = 10;
    };
    serviceConfig = {
      ExecStart = "${makeShellLauncher din-launcher}/bin/din-shell";
      User = "din";
      PAMName = "din-shell";
      IgnoreSIGPIPE = "no";
      # Logged in utmp, for `w` and `who`, as a getty would.
      UtmpIdentifier = "%n";
      UtmpMode = "user";
      TTYPath = "/dev/tty1";
      TTYReset = "yes";
      TTYVHangup = "yes";
      TTYVTDisallocate = "yes";
      StandardInput = "tty-fail";
      StandardOutput = "journal";
      StandardError = "journal";
      # The keyboard layout, as XKB_DEFAULT_* lines that Settings → Keyboard
      # writes (os/din-keyboard.sh). The compositor applies it, and Din
      # inherits it.
      EnvironmentFile = "-/var/lib/din/keyboard";
      Restart = "on-failure";
      RestartSec = 1;
    };
  };
  security.pam.services.din-shell = {
    useDefaultRules = false;
    rules = {
      auth.unix = {
        order = 10000;
        control = "required";
        modulePath = "${config.security.pam.package}/lib/security/pam_unix.so";
        settings.nullok = true;
      };
      account.unix = {
        order = 10000;
        control = "required";
        modulePath = "${config.security.pam.package}/lib/security/pam_unix.so";
      };
      session = {
        unix = {
          order = 10000;
          control = "required";
          modulePath = "${config.security.pam.package}/lib/security/pam_unix.so";
        };
        env = {
          order = 10100;
          control = "required";
          modulePath = "${config.security.pam.package}/lib/security/pam_env.so";
          settings.conffile = "/etc/pam/environment";
          settings.readenv = 0;
        };
        systemd = {
          order = 10200;
          control = "required";
          modulePath = "${config.systemd.package}/lib/security/pam_systemd.so";
        };
      };
    };
  };
  security.polkit.enable = true;
  systemd.targets.graphical.wants = [ "din-shell.service" ];
  systemd.defaultUnit = "graphical.target";

  # din-shell's unit conflicts with the console login on tty1 (autovt@tty1),
  # which getty.target still wants. A system switch re-starts both targets,
  # and whichever job runs last wins: Din was restarted or stopped on every
  # switch. Other VTs still get a login on demand.
  systemd.targets.getty.wants = lib.mkForce [ ];

  # Native Linux software the ordinary way. DinOS users are developers, and
  # the binaries they download (install scripts, release tarballs, AppImages)
  # expect a conventional filesystem that NixOS doesn't have. nix-ld puts a
  # loader at /lib64/ld-linux-x86-64.so.2 that serves the libraries below
  # (on top of its own base set): roughly what desktop, Electron and game
  # binaries link against. envfs fills /bin and /usr/bin from PATH so
  # `#!/bin/bash` scripts run. AppImages launch directly via binfmt.
  #
  # WebKitGTK, the system webview Tauri, wry and other GTK webview apps load
  # instead of bundling a browser engine, is an optional feature (above),
  # after the rest on the library path once it's installed.
  programs.nix-ld = {
    enable = true;
    libraries = with pkgs; [
      glib gtk3 gtk4 gdk-pixbuf pango harfbuzz cairo atk at-spi2-atk at-spi2-core
      fontconfig freetype dbus expat icu libuuid libnotify libsecret
      nss nspr cups krb5 libusb1 fuse fuse3
      libdrm libgbm libglvnd libGL vulkan-loader wayland libxkbcommon
      libx11 libxcb libxext libxfixes libxrandr libxrender libxi libxcursor
      libxcomposite libxdamage libxtst libxscrnsaver libxshmfence libxkbfile
      alsa-lib libpulseaudio pipewire SDL2 zstd
    ];
  };
  environment.sessionVariables.NIX_LD_LIBRARY_PATH =
    lib.mkForce "/run/current-system/sw/share/nix-ld/lib:${featurePart "webkit" "webkitgtk"}/lib:${featurePart "webkit" "libsoup"}/lib";
  services.envfs.enable = true;
  programs.appimage = {
    enable = true;
    binfmt = true;
    # The AppImage environment's locales are the system's (i18n), not glibc's
    # full set: that's another 220 MiB of every language there is.
    #
    # pkexec can't raise privileges in there: bubblewrap always sets
    # no_new_privs, so setuid does nothing, and an AppImage that runs part of
    # itself as root (`pkexec $APPIMAGE --daemon`, System76's Keyboard
    # Configurator) fails with "pkexec must be setuid root". In its place is
    # one that asks the user's systemd to run the real pkexec, outside, with
    # the same input, output and exit status; polkit asks for the password in
    # Din as for any other, and an AppImage it names runs through binfmt.
    #
    # appimage-run says what it's doing ("… installed in …") on standard
    # output, which is the program's: a daemon that answers its app there
    # opens its replies with appimage-run's line, which the app can't read.
    # It says it on standard error instead.
    #
    # AppImages leave out what every ordinary distribution has, but the
    # environment nixpkgs gives them hasn't all of it: libzstd above all,
    # which bundled Qt, libtiff and libsystemd link against (Solarus Editor
    # and Buzz wouldn't start without it), and a few more that bundled
    # libraries name.
    package = pkgs.appimage-run.override {
      extraPkgs = pkgs: with pkgs; [
        zstd libbsd libdecor libdeflate libpng libwebp libxau libxdmcp
        elfutils libffi
      ];
      appimageTools = pkgs.appimageTools // {
        appimage-exec = pkgs.runCommand "appimage-exec.sh" { } ''
          mkdir -p $out/bin
          sed 's/\becho /echo >\&2 /' ${pkgs.appimageTools.appimage-exec}/bin/appimage-exec.sh \
            > $out/bin/appimage-exec.sh
          chmod +x $out/bin/appimage-exec.sh
          ! grep -n '\becho [^>]' $out/bin/appimage-exec.sh
        '';
      };
      buildFHSEnv = args: (pkgs.buildFHSEnv.override {
        callPackage = fn: args: pkgs.callPackage fn (args // {
          pkgs = pkgs // { glibcLocales = config.i18n.glibcLocales; };
        });
      }) (args // {
        extraBwrapArgs = (args.extraBwrapArgs or [ ]) ++ [
          "--ro-bind" "${appimagePkexec}/bin/pkexec" "/run/wrappers/bin/pkexec"
        ];
      });
    };
  };

  # The Nix way works too: `nix run nixpkgs#foo`, `nix profile install ...`.
  # `din` isn't one of Nix's trusted users: a trusted user can hand the
  # daemon options that run code as root, which would get around sudo's
  # password.
  nix.settings.experimental-features = [ "nix-command" "flakes" ];
  # Din's artifacts (dinArtifacts, above) come into the store signed with
  # Din's key, which Nix takes them on.
  nix.settings.extra-trusted-public-keys = [ dinArtifactsKey ];
  # What scripts/din-artifacts.sh builds: the feature parts no binary cache
  # has.
  system.build.din-artifacts = { inherit qemu-reims; };

  # Root shares the disk with home (os/din-install.sh), or on systems
  # installed before Btrfs is a fixed-size volume, so the Nix store mustn't
  # grow without end: old systems leave the boot menu after five (each initrd
  # carries the GPUs' firmware, and the ESP is 512MB), and what's unused for
  # a month goes. Updates also drop systems
  # beyond the boot menu's from the profile (os/din-update.sh).
  nix.gc = {
    automatic = true;
    dates = "weekly";
    options = "--delete-older-than 30d";
  };
  boot.loader.systemd-boot.configurationLimit = 5;
  # Builds do their work in home rather than on root: on systems installed
  # before Btrfs, home is the volume with the rest of the disk, and a disk
  # image needs as much scratch space again as the image, while root also
  # holds the hibernation swap file, as big as memory. Only what a build
  # produces goes into the store on root. Elsewhere it's the same space
  # either way.
  nix.settings.build-dir = "/home/.nix-build";
  systemd.tmpfiles.settings."10-nix-build-dir"."/home/.nix-build".d = {
    mode = "0700";
    user = "root";
    group = "root";
  };
  # Should root run low mid-build anyway, Nix collects garbage until there's
  # room again, rather than failing the build. What it's building is safe:
  # Nix holds it as a temporary root.
  nix.settings.min-free = 3 * 1024 * 1024 * 1024;
  nix.settings.max-free = 10 * 1024 * 1024 * 1024;
  # Settings for this boot alone, which a live USB stick writes (dinos-live).
  nix.extraOptions = "!include /run/din/nix.conf";
  # Builds - system updates' above all, which run in the background - take
  # only the time the desktop leaves.
  nix.daemonCPUSchedPolicy = "idle";
  nix.daemonIOSchedClass = "idle";

  # System updates (os/din-update.sh): DinOS builds Din's source, a checkout
  # in /var/lib/dinos/src, and stages the system for the next boot. A few
  # minutes after starting and every six hours after it last ran, and when
  # Settings asks (`din-update start`); Settings follows it through
  # /var/lib/dinos/state.json (electron/updater.mts).
  systemd.services.din-update = {
    description = "Build and stage DinOS updates";
    after = [ "network-online.target" ];
    wants = [ "network-online.target" ];
    # A live stick isn't updated.
    unitConfig.ConditionPathExists = "!/run/din/live";
    environment = {
      HOME = "/root";
      # ngit's cache of nostr events, and Nix's of flake inputs.
      XDG_CACHE_HOME = "/var/cache/din-update";
    };
    serviceConfig = {
      Type = "oneshot";
      ExecStart = "${din-updater}/bin/din-update run";
      CacheDirectory = "din-update";
      # Its own part is fetching and evaluating; nix-daemon builds (above).
      Nice = 19;
      IOSchedulingClass = "idle";
    };
  };
  # Every system that runs here, at boot or switched to, is noted for the
  # updater, which drops systems that were staged and never started before
  # ones that ran (os/din-update.sh's drop_unrun). Staging one for the next
  # boot (`switch-to-configuration boot`) doesn't activate it. The first line
  # says when the list began: systems from before it may have run.
  system.activationScripts.din-ran = ''
    ran=/var/lib/dinos/ran
    mkdir -p /var/lib/dinos
    [[ -s $ran ]] || echo "# since $(date +%s)" >"$ran"
    grep -qxF "$systemConfig" "$ran" || echo "$systemConfig" >>"$ran"
  '';
  systemd.timers.din-update = {
    wantedBy = [ "timers.target" ];
    timerConfig = {
      OnBootSec = "5min";
      OnUnitInactiveSec = "6h";
      RandomizedDelaySec = "10min";
    };
  };
  # Readable by `din`: Settings watches the state file in it.
  systemd.tmpfiles.settings."10-din-update"."/var/lib/dinos".d = {
    mode = "0755";
    user = "root";
    group = "root";
  };

  # What install scripts and a developer's first hour assume is present.
  # Linux containers (distrobox and Podman, an optional feature above) are the
  # escape hatch for anything else. ngit brings git-remote-nostr, so git takes
  # nostr:// remotes, Din's own among them; it signs through nostrd
  # (flake.nix), as the account it's logged in to there.
  # din-update is there for DIN_UPDATER, above. FFmpeg is how the Assistant
  # edits Studio's takes (os/opencode/skills/studio). `docker` is Podman's,
  # once Linux containers are installed (above). din-agent-cpu and lowcpu
  # keep the Assistant's commands to a share of the computer (below).
  environment.systemPackages = with pkgs; [ git ngit unzip din-keyring din-cli din-updater ffmpeg docker fprintd din-agent-cpu lowcpu ]
    # The command-line userland a Mac ships with, so nobody who sits down at a
    # terminal finds their usual tools missing.
    ++ [
      vim ed file lsof psmisc strace pciutils usbutils sysstat
      # Below NixOS's own lowPrio (10) packages, so the stock `hostname` and
      # `ping` win, and net-tools' `ifconfig` beats inetutils'.
      (lib.setPrio 11 nettools) (lib.setPrio 12 inetutils)
      dnsutils traceroute whois tcpdump
      rsync zip ncompress sharutils pax
      bc units jq libxml2 libxslt sqlite openssl
      perl python3 tcl expect ruby
      screen tmux mksh tcsh dash
      (runCommand "ksh-csh" { } ''
        mkdir -p $out/bin
        ln -s ${mksh}/bin/mksh $out/bin/ksh
        ln -s ${tcsh}/bin/tcsh $out/bin/csh
      '')
      man-pages man-pages-posix texinfo
    ]
    # Not on a Mac, but what developers install first.
    ++ [ ripgrep fd bat htop tree wget gh ]
    # Screenshots of the whole screen, from din-shell's screencopy:
    # WAYLAND_DISPLAY=din-shell grim x.png
    ++ [ grim slurp ]
    # The clipboard from the command line (wl-copy, wl-paste, xclip). Native
    # apps' clipboard is Din's, so these reach the whole desktop.
    ++ [ wl-clipboard xclip ]
    # notify-send, for scripts and long builds: Din is the notification server.
    ++ [ libnotify ]
    # AirPlay from the command line too (`deckmon discover`, `deckmon status`).
    ++ [ din-deckmon ]
    # Pointer themes: Adwaita (GTK's own default) and the others Settings
    # offers; and the icon themes it offers.
    ++ [ adwaita-icon-theme din-cursor-themes din-icon-themes ]
    # GTK 3 apps' theme: libadwaita's look, as GTK 4 apps have it, in Din's
    # colors and light/dark mode (electron/gtk-theme.mts).
    ++ [ adw-gtk3 ]
    # xdg-open, and Din as the handler for the links it opens (see
    # xdg.mime.defaultApplications below).
    ++ [
      xdg-utils
      (writeShellScriptBin "din-open" ''
        [ "$#" -gt 0 ] || exit 0
        exec ${systemd}/bin/busctl --user call pub.soapbox.Din /pub/soapbox/Din \
          org.freedesktop.Application Open 'asa{sv}' "$#" "$@" 0
      '')
      (writeTextDir "share/applications/din-open.desktop" ''
        [Desktop Entry]
        Type=Application
        Name=Din
        Exec=din-open %U
        MimeType=x-scheme-handler/http;x-scheme-handler/https;x-scheme-handler/nsite;x-scheme-handler/nostr;x-scheme-handler/blossom;x-scheme-handler/did;x-scheme-handler/magnet;x-scheme-handler/bitcoin;x-scheme-handler/monero;inode/directory;
        NoDisplay=true
      '')
      # The defaults' mimeapps.list in the system profile's etc/xdg too, which
      # is on XDG_CONFIG_DIRS: appimage-run's sandbox (Signal) puts its own
      # /etc/xdg over the system's, so there xdg-open never sees
      # /etc/xdg/mimeapps.list, and opened links in whatever mimeinfo.cache
      # lists first (a Flatpak browser) or not at all. /run, and the profile
      # in it, comes through.
      (runCommand "din-mimeapps" { } ''
        mkdir -p $out/etc/xdg
        ln -s ${config.environment.etc."xdg/mimeapps.list".source} $out/etc/xdg/mimeapps.list
      '')
    ];
  # Podman's configuration, as virtualisation.podman would make it, for the
  # Linux containers feature's Podman (above), which is rootless: no root
  # service, socket or podman group.
  virtualisation.containers = {
    enable = true;
    containersConf.settings.network = {
      network_backend = "netavark";
      firewall_driver = lib.mkIf config.networking.nftables.enable "nftables";
    };
  };

  # OpenCode, the agent behind Din's Assistant (electron/assistant.mts), is
  # the user's own install in ~/.opencode, which updates itself; the disk
  # image comes with it there (os/flake.nix). On PATH,
  # `opencode` in a Terminal attaches to the same background server Din
  # started. Claude Code, which the Assistant installs for its Claude
  # provider (electron/claude-code.mts), is the user's own in ~/.local/bin,
  # so `claude` works there too.
  # The optional features' programs come last.
  environment.extraInit = ''
    export PATH="$HOME/.opencode/bin:$HOME/.local/bin:$PATH:${featuresPath}"
  '';
  # Its skills for every session on the computer, from OpenCode's system
  # directory: making apps and widgets, editing Studio's recordings,
  # publishing a site as an nsite with `din nsite`, changing DinOS, and making and
  # driving virtual machines. They point at
  # Din's docs and API types, which come along in /etc/din.
  environment.etc."opencode/skills".source = ./opencode/skills;
  # And Din's plugin (opencode/plugins/din): `preview`, which shows a page or a file
  # beside the conversation in the Assistant, and secrets, values the user
  # hands a conversation as environment variables its commands get and the
  # model never sees (`ask_secret`, and + → Secret… in the Assistant). And
  # Shakespeare AI's (opencode/plugins/shakespeare): the provider and its
  # models, connected with a key Din makes (src/lib/shakespeareProvider.ts).
  # And local-models (opencode/plugins/local-models): OpenCode's own Ollama
  # provider, which finds Din's Ollama server by itself, told how much
  # context that server gives each model.
  environment.etc."opencode/plugins".source = ./opencode/plugins;
  # And what every session is told about this computer (opencode/dinos.md):
  # the `din` command, and the `vms` skill for another OS. OpenCode reads no
  # AGENTS.md from its system directory, but its system config's
  # `instructions` add to the user's own config's, after their AGENTS.md.
  environment.etc."opencode/dinos.md".source = ./opencode/dinos.md;
  environment.etc."opencode/opencode.json".text = builtins.toJSON {
    "$schema" = "https://opencode.ai/config.json";
    instructions = [ "/etc/opencode/dinos.md" ];
  };
  environment.etc."din/docs".source = din-root + "/docs";
  # The optional features Settings offers (above, and electron/features.mts).
  environment.etc."dinos/features.json".source = featuresManifest;
  environment.etc."din/din.d.ts".source = din-root + "/src/sdk/din.d.ts";
  environment.etc."din/napplet.ts".source = din-root + "/src/widgets/shared/napplet.ts";

  # Flatpak for desktop apps from Flathub, per user and without root. It
  # requires the desktop portals, which the GTK backend provides, except for
  # the file chooser: that's Din's own picker (electron/file-chooser-portal.mts),
  # for Flatpaks and for Chromium and Electron apps, which ask the portal too.
  services.flatpak.enable = true;
  xdg.portal = {
    enable = true;
    extraPortals = [
      pkgs.xdg-desktop-portal-gtk
      (pkgs.writeTextDir "share/xdg-desktop-portal/portals/din.portal" ''
        [portal]
        DBusName=org.freedesktop.impl.portal.desktop.din
        Interfaces=org.freedesktop.impl.portal.FileChooser
      '')
    ];
    config.common = {
      default = "gtk";
      "org.freedesktop.impl.portal.FileChooser" = "din";
      "org.freedesktop.impl.portal.ScreenCast" = "wlr";
    };
    # Sharing the screen: what a display shows, from din-shell's screencopy,
    # for a page in Din sharing its entire screen (electron/screen-source.mts),
    # never Din's own window, which runs on past the displays for the
    # Assistant's windows. Its chooser shares a display only when Din has
    # just asked for that one, by a note Din leaves in the runtime directory
    # for a few seconds; anything else asking (a Flatpak) finds no note and
    # is refused, as it was with no ScreenCast portal at all.
    wlr = {
      enable = true;
      settings.screencast = {
        chooser_type = "simple";
        chooser_cmd = "${pkgs.writeShellScript "din-screencast-choice" ''
          note="''${XDG_RUNTIME_DIR:-/run/user/$(${pkgs.coreutils}/bin/id -u)}/din/screencast-choice"
          [ -f "$note" ] || exit 0
          read -r until output < "$note" || exit 0
          case "$until" in ""|*[!0-9]*) exit 0 ;; esac
          [ "$(${pkgs.coreutils}/bin/date +%s)" -le "$until" ] || exit 0
          case "$output" in ""|*[!A-Za-z0-9._-]*) exit 0 ;; esac
          printf 'Monitor: %s\n' "$output"
        ''}";
      };
    };
  };
  # The portal copies the screen from din-shell, not from the nested
  # compositor native apps run on (the session's WAYLAND_DISPLAY).
  systemd.user.services.xdg-desktop-portal-wlr.environment.WAYLAND_DISPLAY = "din-shell";
  # xdg-desktop-portal 1.20 can run away: one here grew to 423 MB over a day,
  # taking a fifth of a second of its own CPU for each new client (and every
  # PipeWire client asks its Realtime interface as it starts), then to 14 GB
  # in minutes, answering nothing. It needs about 20 MB, so past 256 MB it's
  # killed and comes straight back, as it does on demand anyway: a client
  # that asks while it's down starts it over D-Bus.
  systemd.user.services.xdg-desktop-portal.serviceConfig = {
    MemoryMax = "256M";
    Restart = "on-failure";
    RestartSec = "1s";
  };

  # Links native apps open go to Din's Web Browser (electron/open-uri.mts),
  # nostr: links too, which Din opens in the app chosen for them, and
  # blossom: links (BUD-10), files Din fetches by their hash, did: links,
  # identifiers the Web Browser has a page about, magnet:
  # links, which Torrents adds, bitcoin: links, which Wallet pays, and
  # monero: links, which the apps that say so open (Ditto).
  # Electron and Chromium apps (Signal) run xdg-open, and Flatpaks ask the
  # portal's OpenURI; both start the default handler, din-open, which hands
  # the links to Din over the session bus. Folders too, which open in Files:
  # an Electron app's "Show in Folder" asks org.freedesktop.FileManager1,
  # which Din answers, and xdg-opens the folder when that isn't there yet.
  xdg.mime.defaultApplications = {
    "inode/directory" = "din-open.desktop";
    "x-scheme-handler/http" = "din-open.desktop";
    "x-scheme-handler/https" = "din-open.desktop";
    "x-scheme-handler/nsite" = "din-open.desktop";
    "x-scheme-handler/nostr" = "din-open.desktop";
    "x-scheme-handler/blossom" = "din-open.desktop";
    "x-scheme-handler/did" = "din-open.desktop";
    "x-scheme-handler/magnet" = "din-open.desktop";
    "x-scheme-handler/bitcoin" = "din-open.desktop";
    "x-scheme-handler/monero" = "din-open.desktop";
  };

  systemd.services.flathub = {
    description = "Add the Flathub Flatpak remote";
    wantedBy = [ "multi-user.target" ];
    wants = [ "network-online.target" ];
    after = [ "network-online.target" ];
    serviceConfig = {
      Type = "oneshot";
      Restart = "on-failure";
      RestartSec = 30;
    };
    script = ''
      ${pkgs.flatpak}/bin/flatpak remote-add --if-not-exists flathub \
        https://dl.flathub.org/repo/flathub.flatpakrepo
    '';
  };

  # The pointer's theme and size are GSettings' (cursor-theme, cursor-size),
  # which dconf keeps and GTK - and through it Chromium - follows live
  # (electron/cursor.mts). The themes are din-cursor-themes, above.
  # DinOS's default is Capitaine at 40 (which shows its 36px images), set
  # in the system's dconf database, under whatever the user picks. The icon
  # theme is GSettings' too (icon-theme), and Din's own by default, and so
  # is GTK 3's theme, adw-gtk3 (above).
  programs.dconf.enable = true;
  programs.dconf.profiles.user.databases = [
    {
      settings."org/gnome/desktop/interface" = {
        cursor-theme = "capitaine-cursors";
        icon-theme = "Din";
        gtk-theme = "adw-gtk3";
        # Din's own interface font (Inter, below), at its text size (14px).
        font-name = "Inter 10.5";
        cursor-size = lib.gvariant.mkInt32 40;
      };
      # Native apps' title bars have the buttons Din's windows do.
      settings."org/gnome/desktop/wm/preferences" = {
        button-layout = "appmenu:minimize,maximize,close";
      };
    }
  ];

  # Emoji and broad Unicode coverage for web content. noto-fonts has no
  # Chinese, Japanese or Korean, which otherwise render as boxes.
  fonts.packages = with pkgs; [
    # Din's interface font, for native apps too (font-name above).
    inter
    # Microsoft's open stand-in for Segoe UI, Windows' UI font, with its
    # metrics: Windows programs' UI font (electron/wine-theme.mts), so their
    # layouts fit as designed. Not in nixpkgs.
    (stdenvNoCC.mkDerivation {
      pname = "selawik";
      version = "1.01";
      src = fetchzip {
        url = "https://github.com/microsoft/Selawik/releases/download/1.01/Selawik_Release.zip";
        stripRoot = false;
        hash = "sha256-BbjXJ8HFXrRklMOnGXyZIZeQ5Oksda4AqQXHmNqN6AQ=";
      };
      installPhase = "install -Dm644 -t $out/share/fonts/truetype *.ttf";
      meta.license = lib.licenses.ofl;
    })
    noto-fonts
    noto-fonts-cjk-sans
    noto-fonts-cjk-serif
    noto-fonts-color-emoji
    nerd-fonts.symbols-only
  ];

  # fontconfig always ships DejaVu Sans, and left as the default sans-serif
  # it wins over the emoji font for the emoticons it has outlines for (😂
  # and friends), which then render as monochrome text. Noto Sans has no
  # emoji, so Chromium falls back to Noto Color Emoji for all of them.
  fonts.fontconfig.defaultFonts = {
    sansSerif = [ "Noto Sans" "Noto Color Emoji" ];
    serif = [ "Noto Serif" "Noto Color Emoji" ];
    monospace = [ "Noto Sans Mono" "Noto Color Emoji" ];
    emoji = [ "Noto Color Emoji" ];
  };

  # The disk image (`nix build ./os#image`) is written directly to a drive and
  # boots via UEFI. systemd-boot installs to the ESP's removable path
  # (EFI/BOOT/BOOTX64.EFI), so no NVRAM entries are needed on the target
  # machine.
  boot.loader.systemd-boot.enable = true;
  boot.loader.efi.canTouchEfiVariables = false;
  # The boot menu picks a system; it doesn't edit one. With the editor (on
  # by default), anyone at the keyboard could add `init=/bin/sh` or
  # `systemd.debug-shell=1` to the kernel's command line: a root shell with
  # no password, or one on tty9 as soon as the owner unlocked the disk.
  boot.loader.systemd-boot.editor = false;

  # A quiet boot: no boot menu (holding Space while it starts brings it
  # back, for older systems), no kernel or systemd chatter, and no cursor.
  # Plymouth covers the rest with the boot screen. And no text console on
  # tty1, where the boot screen and Din are: it took the screen whenever
  # something printed while neither had it, like between the boot screen
  # and Din, or "reboot: Restarting system", which `quiet` doesn't stop.
  # The other terminals (Ctrl+Alt+F2) still have one.
  boot.loader.timeout = 0;
  boot.consoleLogLevel = 3;
  boot.initrd.verbose = false;
  boot.kernelParams = [
    "quiet"
    "udev.log_level=3"
    "rd.udev.log_level=3"
    "systemd.show_status=auto"
    "rd.systemd.show_status=auto"
    "vt.global_cursor_default=0"
    "fbcon=vc:2-63"
  ];

  # The boot screen, which is also where the disk's password is typed. It
  # looks like Din: the user's wallpaper, a clock, a password field. Those,
  # and the keyboard layout to type with, are on the boot partition
  # (os/din-boot-screen.sh), since nothing on the encrypted disk can be read
  # yet. The screen fades to black once root is mounted and stays that way
  # (--retain-splash) until Din fades in over it.
  boot.plymouth = {
    enable = true;
    theme = "din";
    themePackages = [ boot-screen-theme ];
    font = "${pkgs.inter}/share/fonts/truetype/InterVariable.ttf";
  };
  # Plymouth turns the layout into a keymap with libxkbcommon, which looks
  # for XKB's data where it was built to, a store path the initrd only has
  # if it's asked for. It only uses the layout for keyboards it reads through
  # evdev, which nothing loads in the initrd unless asked: without it, the
  # password is typed through the console's US keymap.
  boot.initrd.systemd.storePaths = [ pkgs.xkeyboard_config ];
  boot.initrd.kernelModules = [ "evdev" ];
  # Handing the screen to din-shell. When plymouthd exits, the kernel takes
  # its last frame off the screen, and it's black until din-shell lights it.
  # So, as GDM does, Plymouth is only deactivated before din-shell starts: it
  # gives up the GPU but stays, and its frame stays up. It quits once
  # din-shell has the screen, which is when its socket (din-shell) appears;
  # or after 20 seconds, if that never happens.
  systemd.services.plymouth-quit.serviceConfig.ExecStart = [
    ""
    "${config.boot.plymouth.package}/bin/plymouth deactivate"
  ];
  systemd.services.dinos-boot-screen-quit = {
    description = "Close the boot screen once Din's compositor has the screen";
    wantedBy = [ "multi-user.target" ];
    after = [ "plymouth-quit.service" "din-shell.service" ];
    serviceConfig = {
      Type = "oneshot";
      # Once a boot: later, Plymouth may be the lock screen (os/din-lock.py).
      RemainAfterExit = true;
    };
    script = ''
      for _ in $(seq 200); do
        [ -S /run/user/${toString config.users.users.din.uid}/din-shell ] && break
        sleep 0.1
      done
      ${config.boot.plymouth.package}/bin/plymouth quit --retain-splash || true
    '';
  };

  # Before Plymouth starts: its images into its ImageDir, then from the boot
  # partition, when it turns up within a few seconds, the wallpaper, the
  # keyboard layout (as vconsole.conf, which Plymouth reads its XKB layout
  # from), the time zone, and the clock's format. Anyone who can write the
  # boot partition can replace the initrd too, so this trusts it no less;
  # it still only takes values that look right.
  #
  # On a computer erased (os/din-erase.sh), the disk's key is there too
  # until Setup sets its password, and goes where systemd-cryptsetup looks
  # for one before it asks: the disk opens without asking. By then nothing
  # of the user's is left on it, or what is goes before anything starts.
  boot.initrd.systemd.services.dinos-boot-screen = {
    description = "Prepare DinOS's boot screen";
    unitConfig.DefaultDependencies = false;
    wantedBy = [ "sysinit.target" ];
    after = [ "systemd-udevd.service" "systemd-udev-trigger.service" ];
    before = [ "plymouth-start.service" "sysinit.target" "systemd-cryptsetup@root.service" ];
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
    };
    script = ''
      dir=/run/din-boot
      mkdir -p $dir
      cp /etc/plymouth/themes/din/*.png $dir/

      var=/sys/firmware/efi/efivars/LoaderDevicePartUUID-4a67b082-0a4c-41cf-b6c7-440b29bb8c4f
      [ -r $var ] || exit 0
      uuid=$(tail -c +5 $var | tr -d '\0' | tr A-F a-f)
      esp=/dev/disk/by-partuuid/$uuid
      udevadm wait --timeout=5 "$esp" || exit 0
      mkdir -p $dir/esp
      mount -t vfat -o ro,nosuid,nodev,noexec "$esp" $dir/esp || exit 0
      src=$dir/esp/din

      if [ -f $src/wallpaper.png ] && [ "$(stat -c %s $src/wallpaper.png)" -le 16777216 ]; then
        cp $src/wallpaper.png $dir/
      fi

      if [ -f $src/keyboard ]; then
        conf=""
        while IFS='=' read -r key value; do
          [[ $value =~ ^[A-Za-z0-9_.,:+-]+$ ]] || continue
          case $key in
            XKB_DEFAULT_LAYOUT) conf+="XKBLAYOUT=$value"$'\n' ;;
            XKB_DEFAULT_MODEL) conf+="XKBMODEL=$value"$'\n' ;;
            XKB_DEFAULT_VARIANT) conf+="XKBVARIANT=$value"$'\n' ;;
            XKB_DEFAULT_OPTIONS) conf+="XKBOPTIONS=$value"$'\n' ;;
          esac
        done <$src/keyboard
        if [[ $conf == *XKBLAYOUT=* ]]; then
          rm -f /etc/vconsole.conf
          printf '%s' "$conf" >/etc/vconsole.conf
        fi
      fi

      if [ -f $src/localtime ] && [ "$(head -c 4 $src/localtime)" = TZif ]; then
        rm -f /etc/localtime
        cp $src/localtime /etc/localtime
      fi
      if [ "$(head -c 2 $src/clock 2>/dev/null)" = 12 ]; then
        echo 12 >$dir/clock
      fi

      if [ -s $src/setup.key ]; then
        mkdir -p -m 0700 /run/cryptsetup-keys.d
        (umask 077 && cp $src/setup.key /run/cryptsetup-keys.d/root.key)
      fi

      umount $dir/esp
      rmdir $dir/esp
    '';
  };

  # The boot screen's clock: Plymouth scripts can't tell the time, so it's
  # sent to them as a message every minute until the initrd is done.
  boot.initrd.systemd.services.dinos-boot-clock = {
    description = "Show the time on DinOS's boot screen";
    unitConfig.DefaultDependencies = false;
    wantedBy = [ "sysinit.target" ];
    after = [ "plymouth-start.service" "dinos-boot-screen.service" ];
    conflicts = [ "initrd-switch-root.target" ];
    before = [ "initrd-switch-root.target" ];
    script = ''
      format='%H:%M'
      [ "$(cat /run/din-boot/clock 2>/dev/null)" = 12 ] && format='%I:%M %p'
      last=""
      while :; do
        text="din-clock:$(date +"$format")|$(date +'%A, %B %-d')"
        [ -n "$last" ] && plymouth hide-message --text="$last"
        plymouth display-message --text="$text"
        last=$text
        sleep $((60 - 10#$(date +%S)))
      done
    '';
  };

  # Locking. Closing the lid (or Lock in Din's menu) puts up the lock screen
  # (os/din-lock.py) before the computer sleeps. Where the disk is
  # encrypted, it sleeps for two hours, or until the battery runs low, and
  # then hibernates: memory goes to swap on the encrypted disk and the power
  # goes off, so from then on the disk is locked, and the next unlock is at
  # the boot screen. Coming back from that, the lock screen steps aside,
  # since the password was just typed there. Without encryption there's no
  # password: the computer just sleeps.
  systemd.services.din-lock = {
    description = "Lock the screen";
    wantedBy = [ "sleep.target" ];
    before = [ "sleep.target" ];
    serviceConfig = {
      Type = "notify";
      NotifyAccess = "main";
      ExecStart = "${din-lock}/bin/din-lock run";
      # Plymouth takes the keyboard layout from vconsole.conf.
      BindReadOnlyPaths = [ "-/var/lib/din/vconsole.conf:/etc/vconsole.conf" ];
      # Long enough for a slow GPU to come up: on a timeout the computer
      # would sleep unlocked.
      TimeoutStartSec = 60;
    };
  };
  # Waking from sleep, it draws itself again from scratch: some computers
  # lose what's on the screen while asleep, which left it blank, though it
  # still took the password.
  environment.etc."systemd/system-sleep/din-lock".source = pkgs.writeShellScript "din-lock-sleep" ''
    if [ "$1" = post ]; then
      if [ "$SYSTEMD_SLEEP_ACTION" = hibernate ]; then
        ${din-lock}/bin/din-lock resumed
      else
        ${din-lock}/bin/din-lock woke
      fi
    fi
  '';
  systemd.sleep.settings.Sleep.HibernateDelaySec = "2h";

  # Ctrl+Alt+Delete is Din's: in Din it opens the security options screen
  # (src/components/desktop/SecurityOptions.tsx), as on Windows. On the lock
  # screen's terminal, though, the kernel sees the keys itself and has
  # systemd reboot, so anyone at a locked computer, or someone used to
  # pressing it to sign in, would restart it and lose what was open. The
  # target is masked, and pressing it seven times fast does nothing either.
  systemd.ctrlAltDelUnit = "/dev/null";
  systemd.settings.Manager.CtrlAltDelBurstAction = "none";

  # A crashing Electron writes out gigabytes of core, so one crashing in a loop
  # saturated the disk and stalled every app that writes to it. Bigger crashes
  # still get a journal entry, just no core file.
  systemd.coredump.settings.Coredump = {
    ProcessSizeMax = "2G";
    ExternalSizeMax = "2G";
  };

  # Hibernating takes swap as big as memory. On an encrypted root with room
  # to spare, this makes a swap file there and tells logind to hibernate
  # after sleeping; otherwise lids just suspend, as logind does by default.
  # The resume itself needs nothing more: systemd records where the image
  # went in an EFI variable, which the initrd reads after the disk unlocks.
  systemd.services.dinos-hibernation = {
    description = "Set up hibernation on an encrypted disk";
    wantedBy = [ "multi-user.target" ];
    after = [ "local-fs.target" ];
    path = with pkgs; [ coreutils util-linux e2fsprogs gawk gnugrep btrfs-progs config.systemd.package ];
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
    };
    script = ''
      swap=/var/lib/swap/hibernate
      dropin=/run/systemd/logind.conf.d/50-dinos-hibernate.conf
      mib=$((1024 * 1024))

      root=$(findmnt -nvo SOURCE /)
      if ! lsblk -nso TYPE "$root" | grep -qx crypt; then
        rm -f "$swap" "$dropin"
        exit 0
      fi

      # As big as memory, in whole GiB, if root keeps 16 GiB free besides.
      size=$(awk '/^MemTotal:/ { print int(($2 * 1024 + 2^30 - 1) / 2^30) * 2^30 }' /proc/meminfo)
      have=$(stat -c %s "$swap" 2>/dev/null || echo 0)
      if [ "$have" != "$size" ]; then
        swapoff "$swap" 2>/dev/null || true
        rm -f "$swap"
        free=$(df -B1 --output=avail / | tail -n1)
        if [ $((free - size)) -lt $((16 * 1024 * mib)) ]; then
          echo "Not enough room on root to hibernate."
          rm -f "$dropin"
          exit 0
        fi
        dir=$(dirname "$swap")
        if [ "$(findmnt -no FSTYPE /)" = btrfs ]; then
          # Its own subvolume, so a snapshot of root leaves it out, and
          # without copy-on-write, which swap can't have.
          if ! btrfs subvolume show "$dir" >/dev/null 2>&1; then
            rm -rf "$dir"
            btrfs subvolume create "$dir" >/dev/null
          fi
          chmod 0700 "$dir"
          # An installed root is compressed, as the stick it came from is, and
          # the folder inherits that. A file that inherits it from the folder
          # can't go without copy-on-write, and mkswapfile fails.
          chattr -c "$dir"
          btrfs filesystem mkswapfile --size "$size" "$swap" >/dev/null
        else
          mkdir -p -m 0700 "$dir"
          fallocate -l "$size" "$swap"
          mkswap -q "$swap"
        fi
        chmod 0600 "$swap"
      fi
      # Lowest priority: it's there for hibernating, not to swap to.
      swapon --priority=-2 "$swap" 2>/dev/null || swapon --show=NAME --noheadings | grep -qx "$swap"

      mkdir -p "$(dirname "$dropin")"
      printf '[Login]\nHandleLidSwitch=suspend-then-hibernate\nHandleLidSwitchExternalPower=suspend-then-hibernate\n' >"$dropin"
      systemctl reload systemd-logind || systemctl kill -s HUP systemd-logind
    '';
  };

  # Keeping running with the lid closed, chosen in Settings → Battery & Power
  # (os/din-lid.sh): its logind drop-in lives in /run, so it's written again
  # at every boot, before logind reads its settings.
  systemd.services.din-lid = {
    description = "Choose what closing the lid does";
    wantedBy = [ "multi-user.target" ];
    after = [ "local-fs.target" ];
    before = [ "systemd-logind.service" ];
    unitConfig.ConditionPathExists = "/var/lib/din/lid";
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
      ExecStart = "${din-lid}/bin/din-lid apply";
    };
  };

  # The Assistant's commands, all in one slice of the user's systemd
  # (os/din-agent-cpu.sh): whatever else wants the CPU or the disk wins, and
  # past half the memory the kernel reclaims theirs and slows them down
  # rather than starving the session. Their cores are chosen at runtime,
  # since they depend on the computer and Settings, and applied again at
  # every login. Pinning a slice's cores needs the cpuset controller, which
  # systemd doesn't hand the user's manager by default (and io, for
  # IOWeight); din-agent-cpu also pins each command itself, so it holds
  # before the next login gives the manager them.
  systemd.services."user@".serviceConfig.Delegate = "cpu cpuset io memory pids";
  systemd.user.slices.din-agent = {
    description = "The Assistant's commands";
    sliceConfig = {
      CPUWeight = 20;
      IOWeight = 20;
      MemoryHigh = "50%";
    };
  };
  systemd.user.services.din-agent-cpu = {
    description = "Choose the cores the Assistant's commands get";
    wantedBy = [ "default.target" ];
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
      ExecStart = "${din-agent-cpu}/bin/din-agent-cpu apply";
    };
  };

  # Steam's library goes without copy-on-write where home is Btrfs: games are
  # patched in place, and barely compress. The folder is made ahead, at
  # Flathub's Steam's path, since only what's made in it after the flag is set
  # gets it. (The VMs app does the same for ~/VMs, electron/vms.mts; journald
  # does it for the journal, and mkswapfile for the swap file.)
  systemd.services.din-nocow = {
    description = "Turn copy-on-write off for Steam's library";
    wantedBy = [ "multi-user.target" ];
    after = [ "local-fs.target" ];
    path = with pkgs; [ coreutils util-linux e2fsprogs ];
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
      User = "din";
    };
    script = ''
      [ "$(findmnt -no FSTYPE --target /home/din)" = btrfs ] || exit 0
      dir=/home/din/.var/app/com.valvesoftware.Steam/.local/share/Steam/steamapps
      mkdir -p "$dir"
      # Compression, inherited from home, can't go with it, and Btrfs only
      # takes it once compression's gone, not in the same call.
      chattr -c "$dir"
      chattr +C "$dir"
    '';
  };

  # Keeps the boot partition's copy of the layout and time zone current, for
  # systems whose layout was set before the boot screen had one.
  systemd.services.din-boot-screen-sync = {
    description = "Give DinOS's boot screen the keyboard layout and time zone";
    wantedBy = [ "multi-user.target" ];
    after = [ "boot.mount" ];
    serviceConfig = {
      Type = "oneshot";
      ExecStart = "${din-boot-screen}/bin/din-boot-screen sync";
    };
  };

  # Likewise Caps Lock's remapping and the text consoles' keymap, for layouts
  # set before there were those.
  systemd.services.din-keyboard-remap = {
    description = "Remap keys for DinOS's keyboard layout";
    wantedBy = [ "multi-user.target" ];
    after = [ "systemd-udev-trigger.service" "systemd-vconsole-setup.service" ];
    serviceConfig = {
      Type = "oneshot";
      ExecStart = [
        "${din-keyboard}/bin/din-keyboard remap"
        "${din-keyboard}/bin/din-keyboard console"
      ];
    };
  };
  # The text consoles take the layout din-keyboard writes, not a fixed one.
  environment.etc."vconsole.conf".source = lib.mkForce "/var/lib/din/console.conf";

  # Settings → Date & Time turns setting the clock from the network (and the
  # time zone from where the computer is) off by leaving this file
  # (os/din-time.sh): timedated would disable the unit,
  # which NixOS's read-only /etc doesn't allow.
  systemd.services.systemd-timesyncd.unitConfig.ConditionPathExists = "!/var/lib/din/manual-time";

  # The same image is a live USB stick and, copied by the Installer app, the
  # system on a computer's own disk - often with the stick still plugged in.
  # So nothing is mounted by label, which both copies share: root is the
  # partition of the root type (set on the image, os/make-stick-image.nix) on the disk the
  # boot loader ran from, found by systemd's GPT auto-discovery in a systemd
  # initrd, and /boot is the ESP the boot loader ran from (see the udev rules
  # above).
  #
  # The Installer can encrypt root with LUKS, so the same initrd boots either.
  # These stand in for systemd's 90-image-dissect.rules (masked below): an
  # encrypted root partition shows up as gpt-auto-root-luks and pulls
  # in its own unlock (a passphrase prompt on the console), and the unlocked
  # device becomes gpt-auto-root. A plain root never asks or waits.
  #
  # An installed system's root partition (see os/din-install.sh) holds, under
  # any encryption, Btrfs, whose default subvolume is the system and `@home`
  # home, so the system can be reinstalled without touching anyone's files.
  # The live stick's is laid out the same (os/make-stick-image.nix). Nothing
  # below is about it but mounting home.
  #
  # Systems installed before Btrfs have LVM there instead: a `dinos` volume
  # group with `root` and `home` volumes, both ext4. The group is made with
  # autoactivation off, so neither LVM's own rules nor anything else brings
  # it up; the rules below activate it only when it's in the boot disk's root
  # partition. A DinOS disk that's merely plugged in - the computer's own,
  # under a live stick - is left alone, and two such disks never trip over
  # their shared group name.
  #
  # A device only becomes gpt-auto-root once blkid has said what's on it, and
  # never when that's LVM. systemd's own 90-image-dissect.rules, which the
  # initrd's udev reads from systemd's package, makes any unlocked `root`
  # gpt-auto-root whatever it holds, so on an LVM install root briefly named
  # the volume group itself, before `dinos-root` came up: mounted at once, it
  # failed into an emergency shell hidden behind the boot screen. A check of
  # root before mounting used to win that race. A file of the same name here
  # masks it.
  boot.initrd.systemd.enable = true;
  boot.initrd.services.udev.packages = [
    (pkgs.writeTextFile {
      name = "dinos-mask-image-dissect";
      destination = "/etc/udev/rules.d/90-image-dissect.rules";
      text = "# Masked by DinOS: os/configuration.nix's own rules name root.\n";
    })
  ];
  boot.initrd.services.udev.rules = ''
    SUBSYSTEM=="block", ENV{ID_PART_GPT_AUTO_ROOT}=="1", ENV{ID_FS_TYPE}=="?*", ENV{ID_FS_TYPE}!="crypto_LUKS|LVM2_member", SYMLINK+="gpt-auto-root"
    SUBSYSTEM=="block", ENV{ID_PART_GPT_AUTO_ROOT}=="1", ENV{ID_FS_TYPE}=="crypto_LUKS", SYMLINK+="gpt-auto-root-luks", ENV{SYSTEMD_WANTS}+="systemd-cryptsetup@root.service"
    SUBSYSTEM=="block", ENV{DM_UUID}=="CRYPT-*", ENV{DM_NAME}=="root", ENV{ID_FS_TYPE}=="?*", ENV{ID_FS_TYPE}!="LVM2_member", SYMLINK+="gpt-auto-root"
    SUBSYSTEM=="block", ENV{ID_PART_GPT_AUTO_ROOT}=="1", ENV{ID_FS_TYPE}=="LVM2_member", ENV{SYSTEMD_WANTS}+="dinos-lvm@$kernel.service"
    SUBSYSTEM=="block", ENV{DM_UUID}=="CRYPT-*", ENV{DM_NAME}=="root", ENV{ID_FS_TYPE}=="LVM2_member", ENV{SYSTEMD_WANTS}+="dinos-lvm@$kernel.service"
    SUBSYSTEM=="block", ENV{DM_NAME}=="dinos-root", SYMLINK+="gpt-auto-root"
  '';
  boot.initrd.luks.devices.root = {
    device = "/dev/gpt-auto-root-luks";
    crypttabExtraOpts = [ "noauto" ];
  };
  # `--devices` keeps LVM from looking at any other disk's `dinos` group.
  # Ordered before the root device counts as found, so by the time root is
  # mounted the home volume is there too.
  boot.initrd.systemd.services."dinos-lvm@" = {
    description = "Activate DinOS's volumes on %i";
    unitConfig.DefaultDependencies = false;
    before = [ "initrd-root-device.target" ];
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
      ExecStart = "/bin/lvm vgchange --activate y --devices /dev/%i dinos";
    };
  };
  # /home is mounted here rather than through fileSystems: it's a subvolume
  # of root's Btrfs (on the live stick too), or on older systems a volume of
  # its own, while older sticks and systems installed before the split have
  # no home apart, and must boot as they always have. An installed system that has one must
  # never come up on an empty /home - if it can't be mounted, booting stops.
  boot.initrd.systemd.services.dinos-home = {
    description = "Mount DinOS's home";
    unitConfig.DefaultDependencies = false;
    after = [ "initrd-root-device.target" "sysroot.mount" ];
    requires = [ "sysroot.mount" ];
    before = [ "initrd-fs.target" ];
    requiredBy = [ "initrd-fs.target" ];
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
    };
    # e2fsck exits 1 for errors it fixed; 4 and up is trouble.
    script = ''
      while read -r src dir type rest; do
        if [ "$dir" = /sysroot ]; then root=$src root_type=$type; fi
      done </proc/self/mounts
      if [ -e /dev/mapper/dinos-home ]; then
        e2fsck -p /dev/mapper/dinos-home || [ $? -lt 4 ]
        mount -t ext4 /dev/mapper/dinos-home /sysroot/home
      elif [ "$root_type" = btrfs ]; then
        mount -t btrfs -o subvol=@home "$root" /sysroot/home
      fi
    '';
  };
  # Erasing the computer (os/din-erase.sh). Settings → About isolates
  # din-erase.target, which stops everything but the system's own base, Din
  # and the user's session with it, and erases with nothing of the user's
  # running; then the computer restarts.
  systemd.targets.din-erase = {
    description = "Erase DinOS";
    requires = [ "sysinit.target" "din-erase.service" ];
    after = [ "sysinit.target" "din-erase.service" ];
    unitConfig.AllowIsolate = true;
  };
  systemd.services.din-erase = {
    description = "Erase DinOS's files and settings";
    after = [ "sysinit.target" ];
    unitConfig = {
      DefaultDependencies = false;
      ConditionPathExists = "/var/lib/dinos/erase";
      # Into Setup when it's done, and when it isn't, into the boot that
      # finishes it (din-erase-finish).
      SuccessAction = "reboot";
      FailureAction = "reboot";
    };
    serviceConfig = {
      Type = "oneshot";
      ExecStart = "${din-eraser}/bin/din-erase run";
    };
  };
  # An erase that stopped partway, say with the power cut, is finished at
  # the next boot, before anything has started: here, before home is
  # mounted, a new, empty home takes the old one's place, which is set
  # aside for din-erase-finish to delete with the rest.
  boot.initrd.systemd.services.dinos-erase = {
    description = "Erase DinOS's home";
    unitConfig = {
      DefaultDependencies = false;
      ConditionPathExists = "/sysroot/var/lib/dinos/erase";
    };
    after = [ "initrd-root-device.target" "sysroot.mount" ];
    requires = [ "sysroot.mount" ];
    before = [ "dinos-home.service" "initrd-fs.target" ];
    wantedBy = [ "initrd-fs.target" ];
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
    };
    script = ''
      while read -r src dir type rest; do
        if [ "$dir" = /sysroot ]; then root=$src root_type=$type; fi
      done </proc/self/mounts
      [ "$root_type" = btrfs ] || exit 0

      top=/run/dinos-erase
      mkdir -p $top
      mount -t btrfs -o subvolid=5 "$root" $top
      if [ ! -d $top/@home.new ]; then
        btrfs subvolume create $top/@home.new
        btrfs property set $top/@home.new compression zstd
      fi
      if [ -d $top/@home ]; then
        mv $top/@home "$top/@home.erased.$(date +%s%N)"
      fi
      mv $top/@home.new $top/@home
      umount $top
    '';
  };
  # The rest, once the system's up and before anything that reads what it
  # empties starts.
  systemd.services.din-erase-finish = {
    description = "Finish erasing DinOS";
    wantedBy = [ "sysinit.target" ];
    before = [ "sysinit.target" ];
    after = [ "local-fs.target" "boot.mount" "systemd-journald.service" ];
    unitConfig = {
      DefaultDependencies = false;
      ConditionPathExists = "/var/lib/dinos/erase";
    };
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
      ExecStart = "${din-eraser}/bin/din-erase finish";
    };
  };

  # Waiting for root also waits out the passphrase prompt, so it has no time
  # limit: systemd's default 90 seconds dropped a computer left at the prompt
  # into emergency mode. It's Btrfs on the live stick and an installed
  # system, and ext4 on systems installed before Btrfs (and sticks before
  # them).
  boot.initrd.supportedFilesystems = { btrfs = true; ext4 = true; };
  boot.supportedFilesystems.btrfs = true;
  fileSystems."/" = {
    device = "/dev/gpt-auto-root";
    fsType = "auto";
    options = [ "x-systemd.device-timeout=0" ];
  };
  fileSystems."/boot" = {
    device = "/dev/disk/dinos-esp";
    fsType = "vfat";
    options = [ "umask=0077" "nofail" ];
  };

  # Booted from a USB stick (as the Installer and updater tell, by the root
  # disk being removable or on USB), DinOS keeps what it can off the stick.
  # A cheap one manages about 4 small flushed writes a second, some taking
  # five seconds, and Din froze along with them. So the log stays in memory,
  # reading a file doesn't write its access time, and the filesystem commits
  # once a minute; Din skips Chromium's flushes (the launcher, above) and its
  # caches go in memory too (dinos-live-caches). /run/din/live marks such a
  # boot. What a session keeps - the sign-in, saved WiFi, nostrd's keys -
  # still goes on the stick, for the next boot and for the Installer to copy.
  # The stick has about 1 GiB free (os/make-stick-image.nix), always under
  # Nix's min-free, and all the store on it is the system's own, so Nix
  # doesn't collect garbage there.
  systemd.services.dinos-live = {
    description = "Spare the USB stick DinOS is running from";
    wantedBy = [ "sysinit.target" ];
    before = [ "sysinit.target" ];
    after = [ "local-fs.target" "systemd-journal-flush.service" ];
    unitConfig.DefaultDependencies = false;
    path = [ pkgs.util-linux pkgs.coreutils config.systemd.package ];
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
    };
    script = ''
      root=$(findmnt -nvo SOURCE /)
      part=/sys/class/block/''${root#/dev/}
      [ -e "$part/partition" ] || exit 0
      disk=$(readlink -f "$part/..")
      if [ "$(cat "$disk/removable")" != 1 ] && [[ $disk != */usb* ]]; then
        exit 0
      fi
      mkdir -p /run/din /run/systemd/journald.conf.d
      touch /run/din/live
      mount -o remount,noatime,lazytime,commit=60 /
      printf '[Journal]\nStorage=volatile\n' > /run/systemd/journald.conf.d/dinos-live.conf
      journalctl --relinquish-var
      printf 'min-free = 0\n' > /run/din/nix.conf
    '';
  };
  # How quick the stick is, for Din to say when it's slow
  # (electron/live-stick.mts): 64 uncached 4 KiB reads from random places on
  # it, which is what loading programs does. A good stick takes well under a
  # millisecond for one, a poor one 5 ms or more. Measured once the desktop
  # is up and the stick has quietened, so booting doesn't make a quick one
  # look slow, and written to /run/din/stick-speed as "slow" or "fast" and
  # the median in microseconds.
  systemd.services.dinos-live-speed = {
    description = "Measure the USB stick DinOS is running from";
    wantedBy = [ "graphical.target" ];
    after = [ "graphical.target" "dinos-live.service" ];
    unitConfig.ConditionPathExists = "/run/din/live";
    serviceConfig.Type = "oneshot";
    script = ''
      sleep 20
      ${pkgs.python3}/bin/python3 -I - "$(${pkgs.util-linux}/bin/findmnt -nvo SOURCE /)" <<'PY'
      import mmap, os, random, sys, time
      fd = os.open(sys.argv[1], os.O_RDONLY | os.O_DIRECT)
      blocks = os.lseek(fd, 0, os.SEEK_END) // 4096
      buf = mmap.mmap(-1, 4096)
      times = []
      for _ in range(64):
          start = time.perf_counter()
          os.preadv(fd, [buf], random.randrange(blocks) * 4096)
          times.append(time.perf_counter() - start)
      median = sorted(times)[len(times) // 2]
      verdict = "slow" if median > 0.002 else "fast"
      with open("/run/din/stick-speed.tmp", "w") as f:
          f.write(f"{verdict} {int(median * 1e6)}\n")
      os.rename("/run/din/stick-speed.tmp", "/run/din/stick-speed")
      PY
    '';
  };
  # Chromium's caches under Din's profile (Electron's default name, as Din's
  # host has no package.json of its own) and ~/.cache, as tmpfs.
  systemd.services.dinos-live-caches = {
    description = "Keep Din's caches in memory on a USB stick";
    wantedBy = [ "multi-user.target" ];
    before = [ "systemd-user-sessions.service" "din-shell.service" ];
    after = [ "dinos-live.service" "local-fs.target" ];
    unitConfig.ConditionPathExists = "/run/din/live";
    path = [ pkgs.util-linux pkgs.coreutils ];
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
    };
    script = ''
      home=/home/din
      profile=$home/.config/Electron
      [ -d "$home" ] || exit 0
      for dir in "$home/.cache" "$profile/Cache" "$profile/Code Cache" "$profile/GPUCache" \
        "$profile/DawnGraphiteCache" "$profile/DawnWebGPUCache"; do
        mountpoint -q "$dir" && continue
        runuser -u din -- mkdir -p "$dir"
        mount -t tmpfs -o mode=0700,uid=${toString config.users.users.din.uid},gid=${toString config.ids.gids.users},size=25%,nosuid,nodev tmpfs "$dir"
      done
    '';
  };

  # Storage controllers commonly found in real machines, so the initrd can
  # mount the root filesystem wherever the image lands (NVMe, SATA, USB, SD).
  boot.initrd.availableKernelModules = [
    "xhci_pci" "ehci_pci" "ahci" "nvme" "usb_storage" "usbhid" "sd_mod"
    "sdhci_pci"
    # The ESP, which the boot screen reads before root is unlocked.
    "vfat" "nls_cp437" "nls_iso8859_1"
    # The GPU's driver, which udev loads for the hardware there is. Loaded
    # after root, it takes the screen from the firmware's framebuffer and
    # leaves the panel off until din-shell lights it again; here it's up early
    # and the boot screen moves onto it. On AMD the panel still goes off for
    # about a second then, wherever it supports VSC SDP colorimetry: amdgpu
    # won't keep the firmware's picture for those (dc_validate_boot_timing).
    # Its firmware comes along, about 40MB per initrd.
    "amdgpu" "i915" "xe"
  ];

  # GPU acceleration for din-shell/Electron, plus the firmware real WiFi and
  # graphics hardware needs.
  hardware.graphics.enable = true;
  # Mesa has no VA-API driver for Intel GPUs; this one is what decodes video
  # on them, from Broadwell on.
  hardware.graphics.extraPackages = [ pkgs.intel-media-driver ];
  hardware.enableRedistributableFirmware = true;

  # BlueZ, for Bluetooth devices (Settings and the menu bar pair and connect
  # them through electron/bluetooth.mts, whose agent answers pairing) and for
  # logging in with a phone: the login screen advertises a GATT service the
  # phone sends the account key to (electron/bluetooth-login.mts). BlueZ's
  # D-Bus policy lets any user do both, so `din` needs no group.
  #
  # One ATT channel, no Enhanced ATT: when a phone connects, BlueZ otherwise
  # opens extra EATT channels to it, and those need an encrypted link, so it
  # asks the phone to pair. The login doesn't pair (the handshake carries its
  # own protection), and the phone's pairing popup stalls it until the
  # link times out.
  hardware.bluetooth = {
    enable = true;
    powerOnBoot = true;
    settings.GATT.Channels = 1;
  };

  # PipeWire + WirePlumber back Din's sound panel (wpctl/pw-play via the
  # Electron audio bridge): output/input device selection, per-app volume, and
  # the test tone. rtkit lets the audio threads run at real-time priority.
  # Socket-activated per user session, so the `din` session gets its own
  # instance with no extra configuration.
  #
  # WirePlumber's pause-on-removal (linking.pause-playback) is off: it pauses
  # whatever played to a sink that goes away, and a Bluetooth headset's music
  # sink goes away each time it switches to its call profile for something
  # recording, so music stopped as a call began and after it ended. Din
  # pauses media itself when headphones actually leave (electron/main.mts).
  #
  # Over Bluetooth the computer only ever plays to things (headphones,
  # speakers) and takes calls' audio from a headset; it's never a speaker
  # itself. WirePlumber's default roles also make it an A2DP sink, so a phone
  # connected for files or messages sent its music out of the laptop's
  # speakers. It is a hands-free kit to phones (hfp_hf), so calls can be made
  # and taken here (electron/phone-calls.mts), but refuses a call's audio
  # (default-reject-sco) until one is: calls answered on the phone stay on
  # it. LE Audio's roles stay as they are: a headset needs both of them for
  # its microphone.
  #
  # Bluetooth audio carries on while the screen is locked. WirePlumber lets
  # go of Bluetooth devices whenever its session isn't the one on screen
  # (seat monitoring), so that on a computer several people share, one
  # person's headset isn't held by another's session; the lock screen
  # (din-lock) is a terminal of its own, so headphones went silent as the
  # screen locked, and with the lid closed and the computer kept running
  # (os/din-lid.sh), music stopped. DinOS has the one user, whose session
  # it always is.
  security.rtkit.enable = true;
  services.pipewire = {
    enable = true;
    alsa.enable = true;
    pulse.enable = true;
    wireplumber.extraConfig.din-no-pause-on-profile-switch = {
      "wireplumber.settings"."linking.pause-playback" = false;
    };
    wireplumber.extraConfig.din-bluetooth-while-locked = {
      "wireplumber.profiles".main."monitor.bluez.seat-monitoring" = "disabled";
    };
    wireplumber.extraConfig.din-bluetooth-roles = {
      "monitor.bluez.properties" = {
        "bluez5.roles" = [ "a2dp_source" "bap_sink" "bap_source" "hsp_ag" "hfp_ag" "hfp_hf" ];
        "bluez5.telephony.default-reject-sco" = true;
      };
    };
  };

  # Screen sharing over AirPlay (electron/airplay.mts). deckmon's daemon owns
  # the sessions; it runs in the user manager rather than under Din, so that
  # `deckmon` in the Terminal reaches the same one (one it started itself
  # would capture the Terminal's nested display, not the screen). It finds
  # din-shell by its socket's name. Receivers are found over
  # mDNS, and send timing and sound control back to airplayPorts.
  systemd.user.services.deckmon = {
    description = "AirPlay sender";
    wantedBy = [ "default.target" ];
    unitConfig.ConditionUser = "din";
    environment.WAYLAND_DISPLAY = "din-shell";
    serviceConfig = {
      ExecStart = "${din-deckmon}/bin/deckmon daemon";
      Restart = "on-failure";
    };
  };
  # Ending a session tells the receiver to stop (RTSP TEARDOWN); without it the
  # receiver freezes on the last frame. On shutdown the user manager and the
  # network would otherwise stop together, and Wi-Fi was gone before deckmon
  # got to say goodbye. Ordering it after network.target stops it first.
  systemd.services."user@".after = [ "network.target" ];
  # mDNS, for finding receivers, LocalSend's discovery, and Torrents' peers (uTP, DHT) (above).
  networking.firewall.allowedUDPPorts = [ 5353 localSendPort torrentPeerPort ];
  networking.firewall.allowedUDPPortRanges = [ airplayPorts ];

  # Man and info pages, like any Unix. Skip /share/doc and the NixOS manual to
  # keep the image lean-ish.
  documentation.doc.enable = false;
  documentation.nixos.enable = false;
  environment.defaultPackages = [ ];

  # QEMU demo settings — these apply only to the `./os#vm` variant, never to
  # the disk image.
  virtualisation.vmVariant = {
    # The demo VM has no GPU (no virgl), so fall back to software rendering.
    # --enable-unsafe-swiftshader: with the GPU disabled, Chromium >=137
    # refuses to create even software WebGL contexts without this flag, and
    # the Terminal app needs WebGL for crisp box-drawing glyphs ("unsafe" =
    # SwiftShader is not security-maintained against untrusted WebGL content;
    # acceptable for a demo).
    systemd.services.din-shell.serviceConfig.ExecStart = lib.mkForce
      "${makeShellLauncher (makeDinLauncher "--disable-gpu --enable-unsafe-swiftshader")}/bin/din-shell";

    # Serial console so `npm run os:run` shows boot logs in the terminal too.
    # Plymouth would draw on the serial console instead of the window.
    boot.kernelParams = [ "console=ttyS0" "plymouth.ignore-serial-consoles" ];

    virtualisation = {
      memorySize = 4096;
      cores = 4;
      graphics = true;
      # Emulated HDA card so the sound panel has a real sink/source to detect
      # and select. `audiodev none` = a silent host backend (the demo host may
      # have no audio); the guest device still enumerates and is controllable.
      qemu.options = [
        "-audiodev" "none,id=snd0"
        "-device" "intel-hda"
        "-device" "hda-duplex,audiodev=snd0"
      ];
    };
  };

  system.stateVersion = "26.05";
}
