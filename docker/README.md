# Building DipStick with Docker

This folder builds the firmware in a container. The only thing that has to be
installed on the computer is Docker. The ARM toolchain, `make`, `git` and
Python 3 live in the image; the repository itself is mounted at `/work` when a
build runs, so the source is never copied into the image.

## Quick start

From the repository root:

```
make -C docker h4
make -C docker lite
```

The artifacts appear in `dist/`:

| Build | Artifact |
|---|---|
| H4 | `dist/H4.dfu` (the install file) and `dist/H4.hex` |
| 2.8" H (Lite) | `dist/H.bin` |
| Lite debug | `dist/H-debug.bin` |
| F V2 Rev.D | `dist/NanoVNA-FV2_DipStick-V0.17.bin` (rename to `update.bin`) |
| F V2 Rev.C | `dist/NanoVNA-FV2-RevC_DipStick-V0.17.bin` |
| F V3 | `dist/NanoVNA-FV3_DipStick-V0.2.bin` |
| Original NanoVNA-F | `dist/NanoVNA-F_DipStick-check-1.bin` and `dist/NanoVNA-F_DipStick-V0.2.bin` |
| NanoVNA V2_2 (optional) | `dist/NanoVNA-V2_2-*.bin` |

The H4 `.bin` is not copied: since DipStick 2.0 the H4 image is in two parts
and the `.dfu` (or `.hex`) is the install file. The raw `.bin` holds only the
first part.

The root Makefile forwards the targets too:

```
make docker-h4
make docker-lite
make docker-all
make docker-shell
```

`make docker` prints the same help as `make -C docker help`.

## First run

The first target builds the image: it downloads Ubuntu 24.04 and the ARM
packages, which takes a few minutes and a few GB of Docker storage. Later runs
use the cached image and start in seconds. The image is rebuilt (from cache)
only when `docker/Dockerfile` changes.

The image contains:

- Ubuntu 24.04, the same base as the main CI;
- `gcc-arm-none-eabi` 13.2.1 (C and C++), `binutils-arm-none-eabi`,
  newlib and the newlib C++ library;
- `make`, `git`, `python3`, `bash`, `gawk`;
- the host `build-essential` compiler, for the F V3 tuning check.

The exact compiler and Python versions are printed while the image is built.

## Targets

| Target | What it does |
|---|---|
| `image` | Build the toolchain image only |
| `h4` | H4 release, `TARGET=F303`; runs `tools/check_h4_parts.py` |
| `lite` | 2.8" H Lite, `TARGET=F072`; runs `tools/check_lite.sh` |
| `lite-debug` | Lite debug image (`DT_DEBUG=1`) |
| `fv2` | F V2 Rev.D firmware |
| `fv2-revc` | F V2 Rev.C firmware (`REVC=1`) |
| `fv3` | F V3 firmware (`V3=1`) |
| `f` | Original NanoVNA-F check and DipStick builds |
| `all` | `h4 lite fv2 fv2-revc fv3 f`, one after another |
| `v2` | NanoVNA V2_2 4" and 2.8", after fetching the submodules |
| `v3check` | Host build of the F V3 tuning check |
| `submodules` | `git submodule update --init --recursive` inside the container |
| `webflasher-files` | Collect the browser flasher's release files and manifest |
| `serve` | Serve `webflasher/` at `http://localhost:8000` |
| `shell` | An interactive shell in the image, with the source at `/work` |
| `clean` | Remove Docker build directories and `dist/` |
| `clean-image` | Remove the `dipstick-build:local` image |

`all` is marked `.NOTPARALLEL`, because the F V2/F V3/F builds share their own
`build/` directories.

## How it works

`docker/Makefile` runs:

```
docker run --rm --user <your uid>:<your gid> ... \
  -v "<this repository>:/work" -w /work dipstick-build:local ...
```

The container user is your own user ID, so `build-docker-h4`,
`build-docker-lite` and `dist/` are owned by you, not root. The H4 and Lite
builds use separate directories:

- `build-docker-h4/` — H4 objects and artifacts;
- `build-docker-lite/` — Lite objects;
- `build-docker-lite-dbg/` — Lite debug objects;
- `dist/` — the files listed above.

The F V2/F V3/F Makefiles use their own `build/` directories, and the V2 build
uses `NANOVNA_V2/build` and `NANOVNA_V2/build28`. `make -C docker clean`
removes those too along with `dist/` and the Docker-specific directories.

The root `Makefile` version string comes from `git describe --tags`, so clone
the repository with its `.git` directory (a GitHub ZIP download has no version
history). The build still works without it; the version string is then empty.

## Docker settings

The Makefile accepts:

| Variable | Use |
|---|---|
| `IMAGE` | Image name/tag (default `dipstick-build:local`) |
| `DOCKER` | Docker command (default `docker`) |
| `JOBS` | Parallel make jobs (default the host CPU count) |
| `PORT` | Web flasher port (default `8000`) |
| `GITHUB_TOKEN` | Token for the web flasher's release list, if GitHub rate-limits |
| `UID`, `GID` | Container user (default your host IDs) |
| `USER_FLAGS` | Replace the whole `--user ...` argument |
| `VOLUME_SUFFIX` | Add `:z` on Fedora/SELinux: `make -C docker h4 VOLUME_SUFFIX=:z` |
| `DOCKER_BUILD_FLAGS` | Extra `docker build` flags |
| `DOCKER_RUN_FLAGS` | Extra `docker run` flags |

Examples:

```
make -C docker h4 VOLUME_SUFFIX=:z
make -C docker h4 IMAGE=dipstick-build:test
make -C docker h4 JOBS=8
make -C docker image DOCKER_BUILD_FLAGS=--pull
```

On a Mac with Apple Silicon the image is normally built for `linux/arm64` and
the ARM cross compiler runs natively. If a package is unavailable or the
result looks wrong, build and run it as `linux/amd64` with
`DOCKER_BUILD_FLAGS=--platform linux/amd64` and
`DOCKER_RUN_FLAGS=--platform linux/amd64`.

On Windows, run the commands from Git Bash or WSL where `make`, `id` and the
`cp`/`rm` commands exist, with Docker Desktop running. If `id` is unavailable,
set `UID=0 GID=0`; Docker Desktop still writes the files through its mount.

## Flashing

The Docker build does not flash. A container has no USB access by default and
the firmware update mode is not a serial port. Build the file here, then use
the [browser flasher](../webflasher/README.md), the Windows kits, or `dfu-util`
on the computer that can see the unit.

For the F V2 and F V3, rename the downloaded file to `update.bin` and copy it
to the unit's update drive, as their READMEs describe.

## NanoVNA V2 (optional)

The V2 folder needs its two git submodules:

```
make -C docker v2
```

This runs `git submodule update --init --recursive` in the mounted repository
first, then builds the 4" and 2.8" images. It is separate from `all` because
the submodules are an external dependency and the V2 port has its own release
rules.

## Serve the browser flasher

The image also has Python 3, so the web flasher can be served without
installing Python on the host:

```
make -C docker webflasher-files   # once, and when the releases change
make -C docker serve              # http://localhost:8000
```

From the repository root, `make serve` does the same. The container serves
`webflasher/` with Python's `http.server`, publishes only `127.0.0.1`, and
stops on Ctrl-C. Use another port with:

```
make -C docker serve PORT=8080
```

`webflasher-files` downloads the newest release and test files and writes
`webflasher/firmware/manifest.json`; set `GITHUB_TOKEN` if GitHub's
unauthenticated limit is reached:

```
GITHUB_TOKEN=... make -C docker webflasher-files
```

If the list is missing, the page still works with a file chosen from this
computer. The page needs `localhost` or `https` for WebUSB; this server
provides `localhost`.

## Without make on the host

The wrapper above needs `make` on the host. If you have only Docker, two
commands build the H4 without it:

```
docker build -t dipstick-build docker
docker run --rm --user "$(id -u):$(id -g)" \
  -e HOME=/tmp \
  -e GIT_CONFIG_COUNT=1 -e GIT_CONFIG_KEY_0=safe.directory -e GIT_CONFIG_VALUE_0=/work \
  -v "$PWD:/work" -w /work dipstick-build \
  sh -c 'make -j4 TARGET=F303 BUILDDIR=build-docker-h4'
```

The install file is `build-docker-h4/H4.dfu` (and `build-docker-h4/H4.hex`).
For Lite, use `TARGET=F072 BUILDDIR=build-docker-lite`; the file is
`build-docker-lite/H.bin`.

On Windows PowerShell, leave out `--user "$(id -u):$(id -g)"` (and the
`$(id ...)` part) and use `-v "${PWD}:/work"`; Docker Desktop handles the
mount. The Makefile remains the shorter path when `make` is available.

## Cleaning

```
make -C docker clean
make -C docker clean-image
```

`clean` leaves the image in place so the next build is fast. `clean-image`
also removes it; the next build downloads the packages again.
