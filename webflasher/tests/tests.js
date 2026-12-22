/*
 * Tests for the DipStick web flasher's file layer and DFU engine.
 * They run in a browser (tests/selftest.html) and in Node (run-node.js).
 *
 * Part of DipStick. GPL-3.0-or-later; see LICENSE.
 */
(function (root) {
  'use strict';

  var DF = root.DipStickDfuFile || require('../dfuse-file.js');
  var D = root.DipStickDfu || require('../dfu.js');
  var MockTransport = root.MockTransport || require('./mock-device.js');
  var H = root.TestHarness || require('./harness.js');

  function vectors(length, sp, rv) {
    var data = new Uint8Array(length).fill(0xA5);
    var dv = new DataView(data.buffer);
    dv.setUint32(0, sp === undefined ? 0x20000100 : sp, true);
    dv.setUint32(4, rv === undefined ? 0x08000101 : rv, true);
    return data;
  }

  function partB(length, build, fill) {
    var data = new Uint8Array(length).fill(fill === undefined ? 0x5A : fill);
    var dv = new DataView(data.buffer);
    var value = build === undefined ? 0x12345678 : build;
    dv.setUint32(0, 0x42325444, true);
    dv.setUint32(4, value, true);
    dv.setUint32(length - 8, (0x42325444 ^ 0xFFFFFFFF) >>> 0, true);
    dv.setUint32(length - 4, value, true);
    return data;
  }

  function allValue(bytes, value) {
    for (var i = 0; i < bytes.length; i++) if (bytes[i] !== value) return false;
    return true;
  }

  function sameBytes(a, b) {
    return D.bytesEqual(a, b);
  }

  H.test('packs and reads back a DfuSe file', function () {
    var a = vectors(0x100);
    var b = partB(0x40);
    var file = DF.buildDfuSe([
      { address: 0x08000000, data: a },
      { address: 0x08028000, data: b }
    ]);
    var parsed = DF.parseDfuSe(file);
    H.equal(parsed.targets.length, 1);
    H.equal(parsed.targets[0].elements.length, 2);
    H.equal(parsed.targets[0].elements[0].address, 0x08000000);
    H.equal(parsed.targets[0].elements[1].address, 0x08028000);
    H.assert(sameBytes(parsed.targets[0].elements[0].data, a), 'part A came back unchanged');
    H.assert(sameBytes(parsed.targets[0].elements[1].data, b), 'part B came back unchanged');
    H.equal(parsed.bcdDFUVersion, 0x011a);
  });

  H.test('refuses a DfuSe file whose CRC does not match', function () {
    var file = DF.buildDfuSe([{ address: 0x08000000, data: vectors(0x100) }]);
    var bad = file.slice();
    bad[20] = bad[20] ^ 0xFF;
    var error = H.throws(function () { DF.parseDfuSe(bad); });
    H.equal(error.code, 'crc');
  });

  H.test('detects the unit from the DFU memory name', function () {
    H.equal(DF.modelFromMemoryName('@Internal Flash  /0x08000000/064*0002Kg').model, 'H');
    H.equal(DF.modelFromMemoryName('@Internal Flash  /0x08000000/128*0002Kg').model, 'H4');
    H.equal(DF.modelFromMemoryName('something else'), null);
  });

  H.test('accepts an H4 .dfu and plans only its two parts', function () {
    var plan = DF.planFor('H4', [
      { address: 0x08000000, data: vectors(0x1000) },
      { address: 0x08028000, data: partB(0x1000) }
    ], { format: 'dfuse' });
    H.equal(plan.model, 'H4');
    H.equal(plan.pages[0], 0x08000000);
    H.assert(plan.pages.indexOf(0x08023800) < 0, 'the stock calibration page is not planned');
    H.assert(plan.pages.indexOf(0x08028000) >= 0, 'the second part is planned');
    H.equal(plan.checks.length, 3);
  });

  H.test('refuses an H4 file that would run into the stock calibration slot', function () {
    var error = H.throws(function () {
      DF.planFor('H4', [
        { address: 0x08000000, data: vectors(0x24000) },
        { address: 0x08028000, data: partB(0x1000) }
      ], { format: 'dfuse' });
    });
    H.equal(error.code, 'h4-parta-range');
  });

  H.test('refuses an H4 .dfu without its second part', function () {
    var error = H.throws(function () {
      DF.planFor('H4', [{ address: 0x08000000, data: vectors(0x1000) }], { format: 'dfuse' });
    });
    H.equal(error.code, 'h4-partb');
  });

  H.test('refuses an H4 second part with a missing end mark', function () {
    var b = partB(0x100);
    new DataView(b.buffer).setUint32(b.length - 8, 0, true);
    var error = H.throws(function () {
      DF.planFor('H4', [
        { address: 0x08000000, data: vectors(0x1000) },
        { address: 0x08028000, data: b }
      ], { format: 'dfuse' });
    });
    H.equal(error.code, 'partb-tail');
  });

  H.test('accepts a Lite .bin and refuses a backup as firmware', function () {
    var plan = DF.planFor('H', DF.elementsFromBin(vectors(0x1000)), { format: 'bin' });
    H.equal(plan.model, 'H');
    H.equal(plan.pages.length, 2);
    var error = H.throws(function () {
      DF.planFor('H', DF.elementsFromBin(new Uint8Array(0x20000)), { format: 'bin' });
    });
    H.equal(error.code, 'looks-like-backup');
  });

  H.test('accepts full backups only in restore mode', function () {
    var h = DF.planFor('H', DF.elementsFromBin(vectors(0x20000)), { mode: 'restore', format: 'bin' });
    H.equal(h.mode, 'restore');
    H.equal(h.totalBytes, 0x20000);
    var h4 = DF.planFor('H4', DF.elementsFromBin(vectors(0x40000)), { mode: 'restore', format: 'bin' });
    H.equal(h4.model, 'H4');
    H.equal(h4.warnings.length, 1);
    var error = H.throws(function () {
      DF.planFor('H4', DF.elementsFromBin(vectors(0x1000)), { mode: 'restore', format: 'bin' });
    });
    H.equal(error.code, 'restore-size');
  });

  H.test('refuses the wrong file format for a unit', function () {
    var error1 = H.throws(function () {
      DF.planFor('H4', DF.elementsFromBin(vectors(0x1000)), { format: 'bin' });
    });
    H.equal(error1.code, 'wrong-format');
    var error2 = H.throws(function () {
      DF.planFor('H', [{ address: 0x08000000, data: vectors(0x1000) }], { format: 'dfuse' });
    });
    H.equal(error2.code, 'wrong-format');
  });

  H.test('writes both H4 parts, checks them, and leaves the stock slot alone', async function () {
    var partA = vectors(0x1000);
    var partBBytes = partB(0x1000);
    var plan = DF.planFor('H4', [
      { address: 0x08000000, data: partA },
      { address: 0x08028000, data: partBBytes }
    ], { format: 'dfuse' });
    var mock = new MockTransport({ model: 'H4' });
    mock.fill(0x08023800, 0x5A, 0x4800);
    mock.fill(0x0802D800, 0x33, 0x800);
    var logs = [];
    var engine = new D.DfuEngine(mock, {
      log: function (level, message) { logs.push(level + ': ' + message); }
    });
    var result = await engine.flash(plan, {
      extraReads: [{ address: 0x08023800, length: 0x4800, label: 'the stock calibration slot' }]
    });
    H.equal(result.written, 0x2000);
    H.equal(result.checked, 0x2000);
    H.assert(sameBytes(mock.read(0x08000000, 0x1000), partA), 'part A read back');
    H.assert(sameBytes(mock.read(0x08028000, 0x1000), partBBytes), 'part B read back');
    H.assert(allValue(mock.read(0x08023800, 0x4800), 0x5A), 'the stock slot was not touched');
    H.assert(allValue(mock.read(0x0802D800, 0x800), 0x33), 'DipStick\'s own slots were not touched');
    H.equal(result.extraReads.length, 1);
    H.assert(allValue(result.extraReads[0].data, 0x5A), 'the extra read shows the stock slot');
    H.assert(mock.manifested, 'the install was finished');
    mock.erasedPages.forEach(function (page) {
      var end = page + 0x800;
      H.assert(end <= 0x08023800 || (page >= 0x08028000 && end <= 0x0802D800),
        'no erase outside the two parts: ' + page.toString(16));
    });
    var detached = await engine.detach();
    H.assert(detached, 'the restart request was sent');
    H.assert(mock.detached, 'the simulated unit saw the restart request');
  });

  H.test('writes a Lite image and leaves the memory above it alone', async function () {
    var image = vectors(0x1000);
    var plan = DF.planFor('H', DF.elementsFromBin(image), { format: 'bin' });
    var mock = new MockTransport({ model: 'H' });
    mock.fill(0x0801F800, 0xEE, 0x800);
    var engine = new D.DfuEngine(mock);
    var result = await engine.flash(plan);
    H.equal(result.written, 0x1000);
    H.assert(sameBytes(mock.read(0x08000000, 0x1000), image), 'the image was written');
    H.assert(allValue(mock.read(0x0801F800, 0x800), 0xEE), 'the top of the flash was preserved');
    mock.erasedPages.forEach(function (page) {
      H.assert(page + 0x800 <= 0x08001000, 'only the image pages were erased: ' + page.toString(16));
    });
  });

  H.test('reads a backup the same way dfu-util -U does', async function () {
    var mock = new MockTransport({ model: 'H4' });
    mock.fill(0x08000000, 0x12, 0x4000);
    mock.fill(0x08023800, 0x5A, 0x100);
    var engine = new D.DfuEngine(mock);
    var firmware = await engine.backup(0x08000000, 0x4000);
    H.assert(allValue(firmware, 0x12), 'the backup holds the firmware bytes');
    var slot = await engine.backup(0x08023800, 0x100);
    H.assert(allValue(slot, 0x5A), 'the backup can read the stock slot too');
  });

  H.test('identifies the simulated H4 and H', function () {
    var h4 = new D.DfuEngine(new MockTransport({ model: 'H4' }));
    var h = new D.DfuEngine(new MockTransport({ model: 'H' }));
    H.equal(h4.identify().model, 'H4');
    H.equal(h.identify().model, 'H');
    H.equal(h4.describe().transferSize, 2048);
  });

  H.test('opens a WebUSB device and reads its DFU layout', async function () {
    var MockUsbDevice = root.MockUsbDevice || require('./mock-usb.js');
    var h4 = new MockUsbDevice('@Internal Flash  /0x08000000/128*0002Kg');
    var t4 = await D.openDevice(h4);
    H.equal(t4.info.transferSize, 2048);
    H.equal(t4.info.detachTimeout, 1000);
    H.equal(t4.info.bcdDFUVersion, 0x011a);
    H.equal(t4.info.memoryName, '@Internal Flash  /0x08000000/128*0002Kg');
    H.equal(t4.info.interfaceNumber, 0);
    H.equal(new D.DfuEngine(t4).identify().model, 'H4');
    H.assert(h4.claimed && h4.selectedAlternate, 'the DFU interface was claimed');
    await t4.close();
    H.assert(h4.closed, 'the device was closed');

    var h = new MockUsbDevice('@Internal Flash  /0x08000000/064*0002Kg');
    var th = await D.openDevice(h);
    H.equal(new D.DfuEngine(th).identify().model, 'H');
    await th.close();

    var unknown = new MockUsbDevice('');
    var tu = await D.openDevice(unknown);
    H.equal(tu.info.memoryName, null);
    H.equal(new D.DfuEngine(tu).identify(), null);
    await tu.close();
  });

  H.test('reports the USB step that fails', async function () {
    var MockUsbDevice = root.MockUsbDevice || require('./mock-usb.js');
    var blocked = new MockUsbDevice('', { failOpen: true });
    var e1 = await H.throwsAsync(function () { return D.openDevice(blocked); });
    H.equal(e1.code, 'open');
    H.assert(/Access denied/.test(e1.message), 'the original message is kept');
    H.assert(/SecurityError/.test(e1.detail), 'the original error name is kept');

    var claimed = new MockUsbDevice('', { failClaim: true });
    var e2 = await H.throwsAsync(function () { return D.openDevice(claimed); });
    H.equal(e2.code, 'claim');
    H.assert(/Close other tabs/.test(e2.message), 'the claim advice is kept');

    var noDfu = new MockUsbDevice('', { hasDfu: false });
    var e3 = await H.throwsAsync(function () { return D.openDevice(noDfu); });
    H.equal(e3.code, 'no-dfu');
  });

  H.test('computes SHA-256', async function () {
    var data = new TextEncoder().encode('abc');
    var hash = await DF.sha256Hex(data);
    H.equal(hash, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  H.test('stops when the user asks it to', async function () {
    var mock = new MockTransport({ model: 'H' });
    var plan = DF.planFor('H', DF.elementsFromBin(vectors(0x1000)), { format: 'bin' });
    var engine = new D.DfuEngine(mock);
    engine.cancelled = true;
    var error = await H.throwsAsync(function () { return engine.flash(plan); });
    H.equal(error.code, 'cancelled');
    H.equal(mock.erasedPages.length, 0);
  });

  H.test('retries a block the unit did not take', async function () {
    var mock = new MockTransport({ model: 'H' });
    var engine = new D.DfuEngine(mock);
    var data = new Uint8Array([1, 2, 3, 4]);
    mock.failNextOut = true;
    await engine.writeAt(0x08000000, data);
    H.assert(sameBytes(mock.read(0x08000000, 4), data), 'the retried block was written');
  });

  H.test('refuses a write that does not read back', async function () {
    var mock = new MockTransport({ model: 'H' });
    mock.corruptUpload = true;
    var plan = DF.planFor('H', DF.elementsFromBin(vectors(0x1000)), { format: 'bin' });
    var engine = new D.DfuEngine(mock);
    var error = await H.throwsAsync(function () { return engine.flash(plan); });
    H.equal(error.code, 'verify');
  });
})(typeof globalThis !== 'undefined' ? globalThis : this);
