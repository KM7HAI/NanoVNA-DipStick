# Testing the web flasher on real units

The tests in `tests/` prove the file checks and the simulated USB commands.
They cannot prove that a browser and a real bootloader agree. Before calling a
web flasher change released, run this list on real hardware. An install-kit
change needs **two different units** to pass every line, as RELEASING.md says.

## Before starting

- Use a unit you can recover: the update mode is built into the chip, but keep
  the stock firmware and a backup anyway.
- Use a good USB **data** cable. A charge-only cable is the most common cause of
  "the unit is not in the list".
- Write down the file name, its size and SHA-256 from the release, the unit and
  its hardware version, and the browser and operating system.
- Use the firmware list the workflow published, or run
  `tools/make_webflasher.py` yourself. Do not mix files between models.
- On an H, read Tune and Antenna Check after a clean power cycle, not straight
  after a USB command (see CONTRIBUTING.md).

## Browser and driver matrix

At least one run on each of these, where the hardware is available:

| Browser | System | Expected |
|---|---|---|
| Chrome or Edge | Windows 10/11 | The unit appears after the WinUSB driver (Zadig, `STM32 BOOTLOADER`) |
| Chrome | macOS | The unit appears with no driver |
| Chrome | Linux | The unit appears after the udev rule or with the browser's permission |
| Firefox or Safari | Any | The page says USB flashing is not supported and still downloads `update.bin` |

## H4

1. **Backup, twice.** Put the H4 in update mode. In the web flasher, save a
   backup. Without leaving update mode, run:
   ```
   dfu-util -d 0483:df11 -a 0 -s 0x08000000:262144 -U h4-dfu-util-backup.bin
   ```
   The two files must be exactly 262,144 bytes and have the same SHA-256.
   They were read from the same unchanged flash.
2. **Install DT-2.01 (or the current release).** Choose the H4, connect, save the
   backup, tick that you kept it, install. The page must reach **Done** and say
   that the stock calibration slot is unchanged. Switch the unit off and on.
3. **Check the result.** About shows the expected version. Settings -> Generator
   matches the back label. A saved result and a calibration made before the
   install are still there; measure a known load.
4. **Compare with dfu-util.** Put it back in update mode and read the parts:
   ```
   dfu-util -d 0483:df11 -a 0 -s 0x08000000:140500 -U partA.bin
   dfu-util -d 0483:df11 -a 0 -s 0x08028000:22196 -U partB.bin
   ```
   The lengths match the `.dfu` elements (`python3 tools/dfuse_pack.py --list
   NanoVNA-H4_DipStick-DT-2.01.dfu`). Compare the bytes with the elements; a
   short Python script can write them out:
   ```
   python3 - <<'EOF'
   import sys
   sys.path.insert(0, 'tools')
   import dfuse_pack
   for address, data in dfuse_pack.read('NanoVNA-H4_DipStick-DT-2.01.dfu'):
       open('at-%08x.bin' % address, 'wb').write(data)
   EOF
   cmp at-08000000.bin partA.bin
   cmp at-08028000.bin partB.bin
   ```
5. **The stock slot.** Compare the 18,432 bytes at `0x08023800` before and after:
   ```
   dd if=h4-backup.bin of=stock-before.bin bs=1 skip=$((0x08023800-0x08000000)) count=18432
   dfu-util -d 0483:df11 -a 0 -s 0x08023800:18432 -U stock-after.bin
   cmp stock-before.bin stock-after.bin
   ```
6. **Restore.** In the flasher, choose the backup under *Put an H4 backup back*.
   Connect, make a fresh backup of the current state, restore. The unit must
   start exactly as it did before step 2. Then install the release again.
7. **Wrong unit.** On the H4 tab, connect a 2.8" H. The page must refuse it and
   say nothing was changed. On the H tab, connect the H4; it must refuse that
   too.
8. **Wrong file.** Choose an H4 `.bin` (a 2.0 `.bin` or a backup) in the install
   section. It must be refused with a message about using the `.dfu`.
9. **Unplug it.** Start an install and pull the cable after the progress starts.
   The page must say the unit was unplugged and that it is not damaged. Put it
   back in update mode and install again: it must finish.
10. **Stop.** Start an install, press *Stop after this block* once, and wait. It
    must stop without pretending to finish; install again and let it finish.
11. **A test build.** Tick *Show test builds*, install the newest H4 test build,
    then the release again. Report it in the release test issue.
12. **128 KB unit, if you have one.** Note the NVM size STM32CubeProgrammer
    shows. The web flasher should behave the same as dfu-util; say whether the
    unit kept its calibration at power-off (issue #34).

## 2.8" H (DipStick Lite)

1. **Backup, twice.** Save a backup in the page, then without leaving update
   mode:
   ```
   dfu-util -d 0483:df11 -a 0 -s 0x08000000:131072 -U h-dfu-util-backup.bin
   ```
   Both files must be 131,072 bytes with the same SHA-256.
2. **Install Lite standard.** Choose the H, connect, back up, install. The page
   must reach Done and say the image was read back. Power-cycle. The version is
   expected; a calibration and a saved result from before are still there.
3. **Install Lite Smith chart.** Use the Smith chart entry in the build list.
   It has no SD card or PC link commands; that is expected. Then go back to the
   standard build.
4. **Restore.** Choose the backup under *Put an H backup back*; back up the
   current state first; restore. The unit must start as before.
5. **A 64 KB-reporting unit, if you have one.** Many H units show NVM size 64 KB
   in STM32CubeProgrammer but have 128 KB. The backup must still be 131,072
   bytes and the install must finish, as `dfu-util` does (issue #89).
6. **Wrong unit.** Connect an H4 from the H tab; it must refuse. Try an H4
   `.dfu` on the H; it must refuse the format.
7. **Unplug and stop**, as for the H4.

## F V2 and F V3

The browser only hands over the file; the unit's own updater writes it.

1. Note the board: **Rev.C** or **Rev.D** for the F V2; the start screen's
   Hardware line says which. The page's Board list must offer the right files
   for the revision you choose.
2. Choose the build, click **Download update.bin**, and check that the saved file
   is called exactly `update.bin` and has the SHA-256 the page shows.
3. Switch the unit off. Hold the middle key and switch it on with the USB cable
   in. Copy `update.bin` to the drive, wait a few seconds, eject, switch the
   unit off and on.
4. Check the version and that a calibration can be made and kept.
5. Put SYSJOINT's stock `update.bin` back the same way, then install DipStick
   again. There is no browser backup for these units; the stock file is the way
   back.
6. Repeat the download on a second unit or at least a second run, and check that
   the saved file still has the shown SHA-256. A file that changes between runs
   must not be installed.

## What to report

In the release test issue, use the form in RELEASING.md and include:

- the file name, size and SHA-256, and the unit and hardware version;
- the browser and operating system;
- which lines above passed, failed or were not tested;
- the page's log: open *Log for a bug report* and press *Copy log* before closing
  the page;
- for a failure, what the screen did and whether the stock firmware went back.

Leave serial numbers and other personal details out. A report that everything
passed is as useful as a bug report.
