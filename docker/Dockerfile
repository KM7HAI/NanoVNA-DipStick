# syntax=docker/dockerfile:1
#
# Part of DipStick. GPL-3.0-or-later; see LICENSE in the repository root.
#
# DipStick firmware build environment.
#
# This image contains only the toolchain. The source is mounted at run time
# (see docker/Makefile), so changing the firmware does not invalidate or
# rebuild the image. Nothing is installed on the computer except Docker.
#
# Ubuntu 24.04 is the same base the main CI uses, with arm-none-eabi-gcc 13.2
# (the version CONTRIBUTING.md says the firmware is tested with).
FROM ubuntu:24.04

ARG DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      bash \
      binutils-arm-none-eabi \
      build-essential \
      ca-certificates \
      gawk \
      gcc-arm-none-eabi \
      git \
      libnewlib-arm-none-eabi \
      libstdc++-arm-none-eabi-newlib \
      make \
      python3 \
 && rm -rf /var/lib/apt/lists/* \
 && arm-none-eabi-gcc --version | head -1 \
 && arm-none-eabi-g++ --version | head -1 \
 && python3 --version

ENV HOME=/tmp \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8

WORKDIR /work

LABEL org.opencontainers.image.title="DipStick firmware build" \
      org.opencontainers.image.description="arm-none-eabi-gcc, newlib, make, git and Python 3 for NanoVNA-DipStick" \
      org.opencontainers.image.source="https://github.com/HamRadioDude/NanoVNA-DipStick"

CMD ["bash"]
