# DipStick web flasher

A browser page that installs DipStick on a **4" NanoVNA-H4** or a **2.8" NanoVNA-H**
over USB, and hands out the `update.bin` file for a **NanoVNA-F V2** or **F V3**.
It runs in Chrome, Edge or Opera on a computer. There is nothing to install and
no build step: the page is plain HTML, CSS and JavaScript.

The page does the same job as the Windows kits and `dfu-util`, with the same
release files and the same flash addresses:

1. reads the whole unit into a raw backup file and keeps it;
2. checks the firmware file, its DfuSe CRC and the model it is for;
3. erases only the flash pages the file needs;
4. writes it, reads every byte back and compares;
5. asks the unit to restart.

On the H4 it leaves the stock firmware's calibration slot at
`0x08023800`-`0x08028000` alone and checks that it is still the same afterwards.
It never does a mass erase and never touches the option bytes.

The page is not [nanovna-dipstick.com](https://nanovna-dipstick.com), which is
RaveOfTheWaves's own Beta installer; that site remains available. This one is
part of the repository.

## What is in this folder

| File | What it is |
|---|---|
| `index.html`, `style.css` | the page |
| `app.js` | the steps, checks and messages |
| `dfu.js` | DFU 1.1 and DfuSe over WebUSB |
| `dfuse-file.js` | DfuSe parsing, CRC, model rules and page planning |
| `firmware/` | `manifest.json` and the release files, generated; not committed |
| `tests/` | Node/browser tests, a mock STM32, a file inspector and a UI smoke test |

## What each unit gets

| Unit | File | What the browser does |
|---|---|---|
| NanoVNA-H4 (4") | `NanoVNA-H4_DipStick-*.dfu` | Writes both parts, keeps the stock calibration slot, reads both parts back |
| NanoVNA-H (2.8") | `NanoVNA-H_DipStick-Lite-*.bin` | Writes at `0x08000000`; only the pages it covers are erased |
| NanoVNA-F V2 | `NanoVNA-FV2*_DipStick-*.bin` | Saves it as exactly `update.bin`; you copy it to the unit's update drive |
| NanoVNA-F V3 | `NanoVNA-FV3_DipStick-*.bin` | The same `update.bin` steps |

The original NanoVNA-F, the NanoVNA V2/SAA-2N and the LiteVNA 64 are not handled
here. Their release notes have the file for each.

## How it decides it has the right unit

In update mode the chip reports its flash layout in the DFU interface name:

- `064*0002Kg` is the 2.8" H (64 pages of 2 KB, 128 KB);
- `128*0002Kg` is the H4 (128 pages of 2 KB, 256 KB).

The Windows kits already rely on the same two strings. If the browser cannot
read a name, it asks before doing anything and refuses if you say no. A file for
the wrong unit is refused before the first erase: an H4 `.dfu` does not fit an H,
and a H4 `.bin` is not accepted at all (a 2.0 `.bin` holds only the first part).

## Safety and privacy

- **Backup first.** Nothing is erased until the raw backup has been read, saved
  and (when the browser supports the save picker) read back and checked.
  The backup is byte-for-byte what `dfu-util -U` writes, so either tool can
  restore it.
- **Only the pages the file covers are erased.** There is no full-chip erase, no
  option-byte access and no mass erase command anywhere in `dfu.js`.
- **Read back.** Every element is read back and compared before the install is
  called done. On the H4 the stock calibration slot is read before and after as
  well; if that read fails it is reported as a skipped check, not a failure.
- **Checksums.** Release files are checked against the SHA-256 in
  `firmware/manifest.json`. A file you choose yourself is shown with its hash,
  but there is nothing to compare it with.
- **Nothing is uploaded.** The page only fetches `firmware/...` from its own
  site. The Content-Security-Policy in `index.html` allows no other connection,
  no third-party script and no inline script.
- **Time limits.** USB transfers have a time limit and the write is retried a
  few times. A unit that stops answering is reported with the usual advice: try
  a USB 2 hub, another port and a shorter data cable.

Flashing cannot normally brick an H4 or an H. Update mode is built into the
chip, so the unit can always be flashed again. DipStick is free software with no
warranty; you install it at your own risk.

## Limits

- WebUSB is a desktop Chromium feature. Firefox and Safari cannot flash; the
  page still downloads `update.bin` and links to the release files. Phones are
  not supported for USB flashing.
- Windows needs the WinUSB driver for `STM32 BOOTLOADER` (Zadig). Linux needs
  the udev rule shown on the page. macOS needs no driver.
- The browser does not put the unit into update mode by itself. Use the jog at
  power-on, the firmware menu, or `reset dfu` on the serial port.
- A `.hex` is for STM32CubeProgrammer, not this page. Use the `.dfu` in the
  browser.
- The browser cannot back up an F V2 or F V3. Keep SYSJOINT's stock firmware.
- H4 units that report 128 KB in STM32CubeProgrammer remain at their existing
  risk; see the main README's *128 KB units*.
- Test builds are offered behind a checkbox; the F V3 list is all experimental,
  so it starts open. A test build should be tried by people with the hardware,
  following the release test issue.

## If Chrome says the unit is paired but the page cannot open it

Chrome remembers the permission from an earlier attempt, so its device chooser
shows the unit as "paired" even when the page still cannot use it. The page now
logs every USB step and opens that log when a connection fails.

1. Close other tabs of this page, `dfu-util`, STM32CubeProgrammer and any other
   program that may hold the unit.
2. Unplug the unit, put it back in update mode, and plug it in again.
3. Press **Use the unit this browser already knows**. It skips the chooser and
   opens the remembered unit directly.
4. If it still fails, the log names the step. On Windows an access or permission
   error means the WinUSB driver is missing (Zadig, `STM32 BOOTLOADER`). On Linux
   it means the udev rule is missing.
5. If none of that helps, open an issue with the log from *Log for a bug
   report*.

## Run it on your computer

### 1. Put the release files in `firmware/`

From GitHub releases (the normal way, and what the Pages workflow does):

```
python3 tools/make_webflasher.py --out webflasher/firmware --include-test
```

This reads the release list, takes the newest build of each model and variant,
checks every file, and writes `webflasher/firmware/manifest.json`. It needs
`GITHUB_TOKEN` (or `--token`) if GitHub's unauthenticated limit is reached; the
workflow passes its own token.

From local builds instead:

```
make TARGET=F303
cp build/H4.dfu /tmp/NanoVNA-H4_DipStick-DT-local.dfu
make clean
make TARGET=F072
cp build/H.bin /tmp/NanoVNA-H_DipStick-Lite-local.bin
python3 tools/make_webflasher.py --out webflasher/firmware \
    --file H4:standard=/tmp/NanoVNA-H4_DipStick-DT-local.dfu \
    --file H:standard=/tmp/NanoVNA-H_DipStick-Lite-local.bin
```

Use release-like file names: the tool reads the model and version from them.
For the Smith chart build, rename it too (`...-local-smith.bin`) and use
`--file H:smith=...`; two `--file` entries cannot have the same file name.
`--version` gives a version to files whose names have none.

The tool checks what it collects. An H4 file must have its two parts at
`0x08000000` and `0x08028000`, the stock slot and part B marks must be right, and
an H `.bin` must have a sensible vector table. Anything else stops the run.

### 2. Serve the folder

WebUSB needs `https` or `localhost`. For a local look:

```
python3 -m http.server 8000 --directory webflasher
```

Open <http://localhost:8000> in Chrome or Edge. The page fetches
`firmware/manifest.json` and the files from the same folder. Use
`Ctrl-C` to stop the server.

The page is fully static. Any static host works; the paths are relative.

### 3. Test it without a unit

```
python3 tools/make_webflasher.py --self-test
node webflasher/tests/run-node.js
```

The second command needs Node 20 or later. Both tests are also run by CI.

In a browser, with the local server running:

- <http://localhost:8000/tests/selftest.html> runs the DfuSe and simulated-unit
  tests; it ends with **ALL PASSED** in the page and its title.
- <http://localhost:8000/tests/ui-smoke.html> loads the real page in an iframe,
  checks the build lists, fetches and checks the real DT-2.01 `.dfu` and a Lite
  `.bin`, and ends with **ALL UI CHECKS PASSED**. It does not use a unit.
- `tests/inspect-file.html?model=H4&file=../firmware/NanoVNA-H4_DipStick-DT-2.01.dfu`
  prints the DfuSe elements, the planned erase ranges and the SHA-256 of a real
  file. Use `model=H` for a Lite `.bin`, and add `mode=restore` for a backup.

Headless Chromium can run the same pages:

```
chromium --headless=new --no-sandbox --disable-gpu --virtual-time-budget=30000 \
  --dump-dom http://localhost:8000/tests/selftest.html
```

The mock unit in `tests/mock-device.js` understands set-address, erase-page,
data blocks, upload, status and detach. It proves that an H4 install writes the
two parts, leaves the stock slot and DipStick's slots alone, reads back, and that
a Lite image leaves the top of its flash alone. `tests/mock-usb.js` supplies the
WebUSB side (configuration and string descriptors, interface claim), so the
transport's descriptor parsing is tested as well.

For a real H4 or H, use [TESTING.md](TESTING.md). That is the only test that can
prove the USB path on the actual hardware.

## Publishing

The page is meant to be published from this repository by
`.github/workflows/webflasher.yml`, which:

1. runs the tests above;
2. collects the release files with `tools/make_webflasher.py --include-test`;
3. copies the five page files into the site;
4. publishes it with GitHub Pages.

Enable it once in **Settings -> Pages -> Source: GitHub Actions**. The workflow
runs when a release is published, when the page or its tool changes on `main`,
and from **Actions -> Web flasher -> Run workflow**. The project pages address
is normally `https://<owner>.github.io/NanoVNA-DipStick/`.

Publishing needs `pages: write` and `id-token: write`; the workflow has those
and pins its actions by commit, like the main CI.

## The firmware list

`firmware/manifest.json` is generated and is not in the repository. It holds:

```json
{
  "schema": 1,
  "generated": "2026-12-20T23:30:58Z",
  "repo": "HamRadioDude/NanoVNA-DipStick",
  "builds": [
    {
      "id": "h4-standard-dt-2-01-dt-2-01",
      "model": "H4",
      "variant": "standard",
      "channel": "release",
      "tag": "DT-2.01",
      "version": "DT-2.01",
      "label": "DT-2.01",
      "file": "NanoVNA-H4_DipStick-DT-2.01.dfu",
      "format": "dfuse",
      "size": 163013,
      "sha256": "4fde...",
      "published": "2026-12-20T12:57:51Z",
      "prerelease": false,
      "release_url": "https://github.com/.../releases/tag/DT-2.01",
      "asset_url": "https://github.com/.../download/DT-2.01/...",
      "source": "github"
    }
  ]
}
```

`channel` is `release`, `test`, or `local` (a `--file` run). The page hides
`test` builds unless the box is ticked; the F V3 list starts with the box
ticked because it has no release build yet. One-off debug builds and files made
for a single fault report are left out.

## Notes on the implementation

The DfuSe file format is ST's UM0391; the byte sequence follows `dfu-util`'s
`dfuse.c` (GPL v2 or later) and devanlai's WebDFU (ISC) as references. The code
here is written for this project under the GPL v3 or later; see the repository
LICENSE. It is deliberately small and readable instead of a general DFU
library, and it has no runtime dependency.

The test mock uses the same transport interface as the WebUSB wrapper
(`controlIn` returns bytes, `controlOut` returns a byte count, `close`), so the
engine's erase, write, read-back and detach paths run without a browser or a
unit.

The page is part of DipStick. DipStick is built on NanoVNA-D by DiSlord and the
original NanoVNA by edy555. There is no warranty.
