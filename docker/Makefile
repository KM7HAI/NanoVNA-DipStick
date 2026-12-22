# Docker wrapper for NanoVNA-DipStick builds.
#
# Part of DipStick. GPL-3.0-or-later; see LICENSE in the repository root.
#
# The image in this folder is only the toolchain. The repository is mounted
# at /work when a build runs, so the source is never copied into the image
# and changing the firmware does not invalidate it.
#
#   make -C docker help
#   make -C docker h4
#   make -C docker all
#
# From the repository root the same targets are available as
#   make docker-h4
#
# Artifacts are copied to dist/ on the host.

IMAGE ?= dipstick-build:local
DOCKER ?= docker
DOCKER_DIR := $(abspath $(dir $(lastword $(MAKEFILE_LIST))))
REPO := $(abspath $(DOCKER_DIR)/..)
DIST ?= $(REPO)/dist
PORT ?= 8000
GITHUB_TOKEN ?=

JOBS ?= $(shell nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)
UID ?= $(shell id -u 2>/dev/null || echo 0)
GID ?= $(shell id -g 2>/dev/null || echo 0)
USER_FLAGS ?= --user $(UID):$(GID)
VOLUME_SUFFIX ?=
DOCKER_BUILD_FLAGS ?=
DOCKER_RUN_FLAGS ?=
TOKEN_ENV = $(if $(GITHUB_TOKEN),-e GITHUB_TOKEN="$(GITHUB_TOKEN)",)

GIT_ENV = -e HOME=/tmp \
          -e GIT_CONFIG_COUNT=1 \
          -e GIT_CONFIG_KEY_0=safe.directory \
          -e GIT_CONFIG_VALUE_0=/work

RUN = $(DOCKER) run --rm $(DOCKER_RUN_FLAGS) $(USER_FLAGS) $(GIT_ENV) $(TOKEN_ENV) \
      -v "$(REPO):/work$(VOLUME_SUFFIX)" -w /work "$(IMAGE)"
RUN_TTY = $(DOCKER) run --rm -it $(DOCKER_RUN_FLAGS) $(USER_FLAGS) $(GIT_ENV) $(TOKEN_ENV) \
      -v "$(REPO):/work$(VOLUME_SUFFIX)" -w /work "$(IMAGE)"

H4_BUILD := build-docker-h4
LITE_BUILD := build-docker-lite
LITE_DEBUG_BUILD := build-docker-lite-dbg

.PHONY: help image h4 lite lite-debug fv2 fv2-revc fv3 f v3check submodules v2 \
        all shell webflasher-files serve clean clean-image

help:
	@echo 'DipStick firmware builds in Docker (the source is mounted, not installed).'
	@echo ''
	@echo '  make -C docker image        build the toolchain image'
	@echo '  make -C docker h4           H4 release: dist/H4.dfu and dist/H4.hex'
	@echo '  make -C docker lite         2.8" H Lite: dist/H.bin'
	@echo '  make -C docker lite-debug   Lite debug image: dist/H-debug.bin'
	@echo '  make -C docker fv2          F V2 Rev.D update.bin file'
	@echo '  make -C docker fv2-revc     F V2 Rev.C update.bin file'
	@echo '  make -C docker fv3          F V3 update.bin file'
	@echo '  make -C docker f            original NanoVNA-F check and DipStick files'
	@echo '  make -C docker all          all of the above, one after another'
	@echo '  make -C docker v2           NanoVNA V2_2 4" and 2.8" (needs submodules)'
	@echo '  make -C docker v3check      host build of the F V3 tuning check'
	@echo '  make -C docker submodules   fetch the NanoVNA V2 submodules'
	@echo '  make -C docker webflasher-files  collect the browser flasher firmware list'
	@echo '  make -C docker serve        serve the browser flasher at http://localhost:$(PORT)'
	@echo '  make -C docker shell        a shell in the image, with the source at /work'
	@echo '  make -C docker clean        remove Docker build dirs and dist/'
	@echo ''
	@echo 'Artifacts: $(DIST)'
	@echo 'Image:     $(IMAGE)'
	@echo 'From the repository root: make docker-h4, make docker-all, ...'

image:
	$(DOCKER) build $(DOCKER_BUILD_FLAGS) -t "$(IMAGE)" "$(DOCKER_DIR)"

h4: image
	$(RUN) sh -c 'make -j$(JOBS) TARGET=F303 BUILDDIR=$(H4_BUILD) && python3 tools/check_h4_parts.py $(H4_BUILD)'
	@mkdir -p "$(DIST)"
	cp "$(REPO)/$(H4_BUILD)/H4.dfu" "$(REPO)/$(H4_BUILD)/H4.hex" "$(DIST)/"
	@echo 'H4: $(DIST)/H4.dfu and $(DIST)/H4.hex'

lite: image
	$(RUN) sh -c 'make -j$(JOBS) TARGET=F072 BUILDDIR=$(LITE_BUILD) && tools/check_lite.sh $(LITE_BUILD)/H.elf'
	@mkdir -p "$(DIST)"
	cp "$(REPO)/$(LITE_BUILD)/H.bin" "$(DIST)/H.bin"
	@echo 'Lite: $(DIST)/H.bin'

lite-debug: image
	$(RUN) sh -c 'make -j$(JOBS) TARGET=F072 DT_DEBUG=1 BUILDDIR=$(LITE_DEBUG_BUILD)'
	@mkdir -p "$(DIST)"
	cp "$(REPO)/$(LITE_DEBUG_BUILD)/H.bin" "$(DIST)/H-debug.bin"
	@echo 'Lite debug: $(DIST)/H-debug.bin'

fv2: image
	$(RUN) sh -c 'make -C NANOVNA_F_V2 clean && make -C NANOVNA_F_V2 -j$(JOBS) all'
	@mkdir -p "$(DIST)"
	cp "$(REPO)"/NANOVNA_F_V2/build/NanoVNA-FV2_DipStick-*.bin "$(DIST)/"
	@echo 'F V2 Rev.D: $(DIST)/NanoVNA-FV2_DipStick-*.bin'

fv2-revc: image
	$(RUN) sh -c 'make -C NANOVNA_F_V2 clean && make -C NANOVNA_F_V2 -j$(JOBS) all REVC=1'
	@mkdir -p "$(DIST)"
	cp "$(REPO)"/NANOVNA_F_V2/build/NanoVNA-FV2-RevC_DipStick-*.bin "$(DIST)/"
	@echo 'F V2 Rev.C: $(DIST)/NanoVNA-FV2-RevC_DipStick-*.bin'

fv3: image
	$(RUN) sh -c 'make -C NANOVNA_F_V2 clean && make -C NANOVNA_F_V2 -j$(JOBS) all V3=1'
	@mkdir -p "$(DIST)"
	cp "$(REPO)"/NANOVNA_F_V2/build/NanoVNA-FV3_DipStick-*.bin "$(DIST)/"
	@echo 'F V3: $(DIST)/NanoVNA-FV3_DipStick-*.bin'

f: image
	$(RUN) sh -c 'make -C NANOVNA_F clean && make -C NANOVNA_F -j$(JOBS) all dipstick'
	@mkdir -p "$(DIST)"
	cp "$(REPO)"/NANOVNA_F/build/NanoVNA-F_DipStick-check-*.bin "$(DIST)/"
	cp "$(REPO)"/NANOVNA_F/build/NanoVNA-F_DipStick-V*.bin "$(DIST)/"
	@echo 'Original F: $(DIST)/NanoVNA-F_DipStick-*.bin'

v3check: image
	$(RUN) sh -c 'make -C NANOVNA_F_V2 v3check'
	@echo 'Host check: NANOVNA_F_V2/build/v3check (run it with: make -C docker shell)'

webflasher-files: image
	$(RUN) sh -c 'python3 tools/make_webflasher.py --out webflasher/firmware --include-test'
	@echo 'Web flasher files: $(REPO)/webflasher/firmware/manifest.json'

serve: image
	@echo 'Serving the web flasher at http://localhost:$(PORT) (Ctrl-C stops it).'
	@[ -f "$(REPO)/webflasher/firmware/manifest.json" ] || echo 'No firmware list yet: run make -C docker webflasher-files, or choose a file from this computer in the page.'
	$(DOCKER) run --rm --init $(DOCKER_RUN_FLAGS) $(USER_FLAGS) $(GIT_ENV) $(TOKEN_ENV) \
	  -v "$(REPO):/work$(VOLUME_SUFFIX)" -w /work \
	  -p "127.0.0.1:$(PORT):8000" "$(IMAGE)" \
	  python3 -m http.server 8000 --bind 0.0.0.0 --directory webflasher

submodules: image
	$(RUN) git submodule update --init --recursive

v2: image
	$(RUN) git submodule update --init --recursive
	$(RUN) sh -c 'make -C NANOVNA_V2 -j$(JOBS)'
	@mkdir -p "$(DIST)"
	cp "$(REPO)"/NANOVNA_V2/build/NanoVNA-V2_2-4inch_DipStick-*.bin "$(DIST)/"
	$(RUN) sh -c 'make -C NANOVNA_V2 -j$(JOBS) SCREEN=28'
	cp "$(REPO)"/NANOVNA_V2/build28/NanoVNA-V2_2-2.8inch_DipStick-*.bin "$(DIST)/"
	@echo 'V2_2: $(DIST)/NanoVNA-V2_2-*.bin'

all: h4 lite fv2 fv2-revc fv3 f
.NOTPARALLEL: all

shell: image
	$(RUN_TTY) bash

clean:
	rm -rf "$(DIST)" \
	  "$(REPO)/$(H4_BUILD)" "$(REPO)/$(LITE_BUILD)" "$(REPO)/$(LITE_DEBUG_BUILD)" \
	  "$(REPO)/NANOVNA_F_V2/build" "$(REPO)/NANOVNA_F/build" \
	  "$(REPO)/NANOVNA_V2/build" "$(REPO)/NANOVNA_V2/build28"
	@echo 'Removed Docker build outputs.'

clean-image:
	-$(DOCKER) image rm "$(IMAGE)"
	@echo 'Removed $(IMAGE) (if it was there).'
