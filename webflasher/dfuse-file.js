/*
 * DipStick web flasher: DfuSe files, CRC and image checks.
 *
 * Part of DipStick. This is free software under the GNU General Public
 * License, version 3 or later; see LICENSE in the repository root.
 *
 * The file format is ST's DfuSe 1.1a (UM0391), the same one
 * tools/dfuse_pack.py writes and dfu-util reads. The checks here are the
 * browser's equivalent of tools/check_h4_parts.py and the Windows kits:
 * the stock firmware's calibration slot must never be written by an
 * install, and the two H4 parts must both be present and complete.
 */
(function (root) {
  'use strict';

  var PREFIX_SIZE = 11;       // "DfuSe", version, dwLength, bTargets
  var TARGET_SIZE = 274;      // "Target", alt, named, 255-byte name, size, elements
  var ELEMENT_HEADER = 8;     // dwElementAddress, dwElementSize
  var SUFFIX_SIZE = 16;       // device, product, vendor, bcdDFU, "UFD", length, CRC
  var DFUSE_VERSION = 0x011a;
  var PARTB_MAGIC = 0x42325444; // "DT2B", DT_PARTB_MAGIC in ui.c

  var MODELS = {
    H: {
      id: 'H',
      label: 'NanoVNA-H (2.8")',
      flashStart: 0x08000000,
      flashEnd: 0x08020000,
      pageSize: 0x800,
      backupSize: 0x20000,
      memoryPages: 64
    },
    H4: {
      id: 'H4',
      label: 'NanoVNA-H4 (4")',
      flashStart: 0x08000000,
      flashEnd: 0x08040000,
      pageSize: 0x800,
      backupSize: 0x40000,
      memoryPages: 128,
      stockSlot: { start: 0x08023800, end: 0x08028000 },
      partB: { start: 0x08028000, end: 0x0802D800 },
      dtSlots: 0x0802D800,
      partBMagic: PARTB_MAGIC
    }
  };

  function DfuFileError(message, code) {
    var err = new Error(message);
    err.name = 'DfuFileError';
    err.code = code || 'bad-file';
    return err;
  }

  function toBytes(input) {
    if (input instanceof Uint8Array) return input;
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    if (Array.isArray(input)) return Uint8Array.from(input);
    throw DfuFileError('No file data was read.', 'no-data');
  }

  function viewOf(bytes) {
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  function latin1(bytes, start, length) {
    var out = '';
    for (var i = 0; i < length; i++) out += String.fromCharCode(bytes[start + i]);
    return out;
  }

  /* CRC-32, the usual reflected 0xEDB88320 one. DfuSe stores its complement. */
  var crcTable = null;
  function crc32(bytes) {
    if (!crcTable) {
      crcTable = new Uint32Array(256);
      for (var n = 0; n < 256; n++) {
        var c = n;
        for (var k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        crcTable[n] = c >>> 0;
      }
    }
    var crc = 0xFFFFFFFF;
    for (var i = 0; i < bytes.length; i++) {
      crc = crcTable[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
    }
    return (crc ^ 0xFFFFFFFF) >>> 0;
  }

  function dfuseCrc(bytes) {
    return (~crc32(bytes)) >>> 0;
  }

  /*
   * Read a DfuSe file. Returns its targets and elements, or throws a
   * DfuFileError whose message can be shown to the user.
   */
  function parseDfuSe(input) {
    var bytes = toBytes(input);
    var min = PREFIX_SIZE + TARGET_SIZE + SUFFIX_SIZE;
    if (bytes.length < min) throw DfuFileError('This file is too short to be a .dfu file.', 'short');
    var dv = viewOf(bytes);

    if (latin1(bytes, 0, 5) !== 'DfuSe') {
      throw DfuFileError('This is not a .dfu file. Download the release file again.', 'signature');
    }
    if (bytes[5] !== 1) {
      throw DfuFileError('This .dfu file uses an older format that this flasher does not read.', 'version');
    }
    var dwLength = dv.getUint32(6, true);
    if (dwLength !== bytes.length - SUFFIX_SIZE) {
      throw DfuFileError('This .dfu file is cut short or has extra data. Download it again.', 'length');
    }
    var targetCount = bytes[10];
    if (targetCount < 1) throw DfuFileError('This .dfu file has no images in it.', 'targets');

    var stored = dv.getUint32(bytes.length - 4, true);
    var calculated = dfuseCrc(bytes.subarray(0, bytes.length - 4));
    if (stored !== calculated) {
      throw DfuFileError('This .dfu file failed its CRC check. Download it again.', 'crc');
    }

    var at = PREFIX_SIZE;
    var limit = bytes.length - SUFFIX_SIZE;
    var targets = [];
    for (var t = 0; t < targetCount; t++) {
      if (at + TARGET_SIZE > limit) throw DfuFileError('This .dfu file is damaged (target header).', 'target');
      if (latin1(bytes, at, 6) !== 'Target') throw DfuFileError('This .dfu file is damaged (no target).', 'target');
      var target = {
        alternateSetting: bytes[at + 6],
        named: dv.getUint32(at + 7, true) !== 0,
        name: latin1(bytes, at + 11, 255).replace(/\0+$/, ''),
        elements: []
      };
      var targetSize = dv.getUint32(at + 266, true);
      var elementCount = dv.getUint32(at + 270, true);
      at += TARGET_SIZE;
      var stop = at + targetSize;
      if (stop > limit) throw DfuFileError('This .dfu file is damaged (target size).', 'target');
      for (var e = 0; e < elementCount; e++) {
        if (at + ELEMENT_HEADER > stop) throw DfuFileError('This .dfu file is damaged (element header).', 'element');
        var address = dv.getUint32(at, true);
        var size = dv.getUint32(at + 4, true);
        at += ELEMENT_HEADER;
        if (!size || at + size > stop) throw DfuFileError('This .dfu file is damaged (element data).', 'element');
        target.elements.push({ address: address, data: bytes.slice(at, at + size) });
        at += size;
      }
      if (at !== stop) throw DfuFileError('This .dfu file is damaged (element count).', 'element');
      targets.push(target);
    }
    if (at !== limit) throw DfuFileError('This .dfu file has unexpected data in it.', 'trailing');

    var suffix = bytes.length - SUFFIX_SIZE;
    if (latin1(bytes, suffix + 8, 3) !== 'UFD' || bytes[suffix + 11] !== SUFFIX_SIZE) {
      throw DfuFileError('This .dfu file has no DfuSe suffix. Download it again.', 'suffix');
    }
    var bcdDFU = dv.getUint16(suffix + 6, true);
    if (bcdDFU !== DFUSE_VERSION) {
      throw DfuFileError('This .dfu file is not DfuSe version 1.1a.', 'suffix-version');
    }
    if (!targets.length || !targets[0].elements.length) {
      throw DfuFileError('This .dfu file holds no firmware.', 'empty');
    }
    return { targets: targets, bcdDFUVersion: bcdDFU, crc: stored, size: bytes.length };
  }

  /* Build a DfuSe file. Used by the tests and for small fixtures. */
  function buildDfuSe(elements, options) {
    options = options || {};
    var parts = (elements || []).map(function (e) {
      return { address: e.address >>> 0, data: toBytes(e.data) };
    }).sort(function (a, b) { return a.address - b.address; });
    if (!parts.length) throw DfuFileError('A .dfu file needs at least one part.', 'empty');
    var end = null;
    parts.forEach(function (p) {
      if (!p.data.length) throw DfuFileError('A .dfu part is empty.', 'empty');
      if (end !== null && p.address < end) throw DfuFileError('Two .dfu parts overlap.', 'overlap');
      end = p.address + p.data.length;
    });

    var elementBytes = 0;
    parts.forEach(function (p) { elementBytes += ELEMENT_HEADER + p.data.length; });
    var target = new Uint8Array(TARGET_SIZE + elementBytes);
    var td = viewOf(target);
    target.set([0x54, 0x61, 0x72, 0x67, 0x65, 0x74], 0); // "Target"
    target[6] = options.alternateSetting || 0;
    td.setUint32(7, 1, true);
    var name = (options.name || 'ST...').slice(0, 254);
    for (var i = 0; i < name.length; i++) target[11 + i] = name.charCodeAt(i) & 0xFF;
    td.setUint32(266, elementBytes, true);
    td.setUint32(270, parts.length, true);
    var at = TARGET_SIZE;
    parts.forEach(function (p) {
      td.setUint32(at, p.address, true);
      td.setUint32(at + 4, p.data.length, true);
      at += ELEMENT_HEADER;
      target.set(p.data, at);
      at += p.data.length;
    });

    var body = new Uint8Array(PREFIX_SIZE + target.length);
    body.set([0x44, 0x66, 0x75, 0x53, 0x65], 0); // "DfuSe"
    body[5] = 1;
    viewOf(body).setUint32(6, PREFIX_SIZE + target.length, true);
    body[10] = 1;
    body.set(target, PREFIX_SIZE);

    var all = new Uint8Array(body.length + SUFFIX_SIZE);
    all.set(body, 0);
    var sd = viewOf(all);
    var s = body.length;
    sd.setUint16(s + 0, 0, true);
    sd.setUint16(s + 2, options.productId || 0xDF11, true);
    sd.setUint16(s + 4, options.vendorId || 0x0483, true);
    sd.setUint16(s + 6, DFUSE_VERSION, true);
    all.set([0x55, 0x46, 0x44], s + 8);           // "UFD"
    all[s + 11] = SUFFIX_SIZE;
    sd.setUint32(s + 12, dfuseCrc(all.subarray(0, s + 12)), true);
    return all;
  }

  function elementsFromBin(input, address) {
    return [{ address: (address === undefined ? 0x08000000 : address) >>> 0, data: toBytes(input) }];
  }

  function detectFormat(bytes) {
    var b = toBytes(bytes);
    if (b.length >= 5 && latin1(b, 0, 5) === 'DfuSe') return 'dfuse';
    return 'bin';
  }

  /*
   * Work out which unit a DFU interface belongs to from its memory layout
   * name, the string the Windows kit's dfu-util listing shows as
   * /0x08000000/064*0002Kg (H) or /0x08000000/128*0002Kg (H4).
   */
  function modelFromMemoryName(name) {
    if (!name || typeof name !== 'string') return null;
    var segment = /\/\s*0x([0-9a-fA-F]+)\s*\/\s*([0-9]+)\s*\*\s*([0-9]+)\s*([bBkKmM])\s*([a-gA-G])/g;
    var total = 0;
    var pageSize = null;
    var match;
    while ((match = segment.exec(name))) {
      var scale = { b: 1, k: 1024, m: 1048576 }[match[4].toLowerCase()];
      var sectors = parseInt(match[2], 10);
      var size = sectors * parseInt(match[3], 10) * scale;
      var properties = match[5].toLowerCase().charCodeAt(0) - 96; // a=1, b=2, ... g=7
      if (properties & 0x2) { // erasable
        total += size;
        if (pageSize === null) pageSize = parseInt(match[3], 10) * scale;
      }
    }
    if (total === 0x20000) return { model: 'H', pageSize: pageSize || 0x800, memoryName: name, flashSize: total };
    if (total === 0x40000) return { model: 'H4', pageSize: pageSize || 0x800, memoryName: name, flashSize: total };
    var short = /(\d{3})\s*\*\s*0002/.exec(name);
    if (short) {
      var pages = parseInt(short[1], 10);
      if (pages === 64) return { model: 'H', pageSize: 0x800, memoryName: name, flashSize: 0x20000 };
      if (pages === 128) return { model: 'H4', pageSize: 0x800, memoryName: name, flashSize: 0x40000 };
    }
    return null;
  }

  function checkVectors(element, model) {
    if (element.data.length < 8) {
      throw DfuFileError('This file is too short to be firmware.', 'vectors');
    }
    var dv = viewOf(element.data);
    var sp = dv.getUint32(0, true);
    var rv = dv.getUint32(4, true);
    if (sp < 0x20000000 || sp > 0x20040000) {
      throw DfuFileError('This does not look like firmware for ' + model.label + ' (its start-up stack pointer is wrong).', 'vectors');
    }
    if ((rv & 1) === 0) {
      throw DfuFileError('This does not look like firmware for ' + model.label + ' (its start address is not in Thumb mode).', 'vectors');
    }
    var entry = rv & ~1;
    if (entry < element.address || entry >= element.address + element.data.length) {
      throw DfuFileError('This does not look like firmware for ' + model.label + ' (its start address is outside the file).', 'vectors');
    }
  }

  function checkPartB(element, model) {
    if (element.data.length < 16) {
      throw DfuFileError('The second part of this H4 file is too short. Install the .dfu again from the release.', 'partb');
    }
    var dv = viewOf(element.data);
    var head = dv.getUint32(0, true);
    var headBuild = dv.getUint32(4, true);
    var tailAt = element.data.length - 8;
    var tail = dv.getUint32(tailAt, true);
    var tailBuild = dv.getUint32(tailAt + 4, true);
    if (head !== model.partBMagic) {
      throw DfuFileError('The second part of this H4 file is missing its start mark. Install the .dfu again from the release.', 'partb-head');
    }
    if (tail !== ((model.partBMagic ^ 0xFFFFFFFF) >>> 0)) {
      throw DfuFileError('The second part of this H4 file is incomplete. Install the .dfu again from the release.', 'partb-tail');
    }
    if (headBuild !== tailBuild) {
      throw DfuFileError('The two marks in the second part of this H4 file carry different build numbers. Install the .dfu again from the release.', 'partb-build');
    }
    return headBuild >>> 0;
  }

  function pagesOf(elements, pageSize) {
    var seen = {};
    var pages = [];
    elements.forEach(function (e) {
      var first = Math.floor(e.address / pageSize) * pageSize;
      var last = Math.floor((e.address + e.data.length - 1) / pageSize) * pageSize;
      for (var p = first; p <= last; p += pageSize) {
        if (!seen[p]) { seen[p] = true; pages.push(p); }
      }
    });
    pages.sort(function (a, b) { return a - b; });
    return pages;
  }

  /*
   * Check what a file would do to a unit and work out which flash pages to
   * erase. options.mode is 'install' (default) or 'restore', and
   * options.format is 'dfuse' or 'bin' (optional; checked when given).
   *
   * Returns { model, mode, elements, pages, totalBytes, warnings, checks }.
   */
  function planFor(modelId, elements, options) {
    options = options || {};
    var model = MODELS[modelId];
    if (!model) throw DfuFileError('Choose whether this is an H4 or a 2.8" H.', 'model');
    var mode = options.mode === 'restore' ? 'restore' : 'install';
    var format = options.format || null;
    if (format === 'dfuse' && modelId === 'H') {
      throw DfuFileError('This is a .dfu file. The 2.8" NanoVNA-H takes the .bin file from the release.', 'wrong-format');
    }
    if (format === 'bin' && modelId === 'H4' && mode === 'install') {
      throw DfuFileError('Install the .dfu on an H4, not a .bin. A .bin holds only the first part of DipStick 2.0.', 'wrong-format');
    }
    if (mode === 'restore' && format === 'dfuse') {
      throw DfuFileError('A backup is a .bin file, not a .dfu file.', 'wrong-format');
    }

    var els = (elements || []).map(function (e) {
      return { address: e.address >>> 0, data: toBytes(e.data) };
    }).sort(function (a, b) { return a.address - b.address; });
    if (!els.length) throw DfuFileError('The file holds no firmware.', 'empty');

    var end = null;
    els.forEach(function (e) {
      if (!e.data.length) throw DfuFileError('One part of the file is empty.', 'empty');
      if (end !== null && e.address < end) {
        throw DfuFileError('The file has two parts that overlap.', 'overlap');
      }
      end = e.address + e.data.length;
      if (e.address < model.flashStart || end > model.flashEnd) {
        throw DfuFileError('This file does not fit on ' + model.label + '. It is for another unit.', 'range');
      }
    });

    var pages = pagesOf(els, model.pageSize);
    var totalBytes = els.reduce(function (n, e) { return n + e.data.length; }, 0);
    var warnings = [];
    var checks = [];

    if (mode === 'restore') {
      if (els.length !== 1 || els[0].address !== model.flashStart || els[0].data.length !== model.backupSize) {
        throw DfuFileError('A ' + model.label + ' backup must be exactly ' + model.backupSize +
          ' bytes and start at 0x08000000. This file is ' + els[0].data.length + ' bytes.', 'restore-size');
      }
      try {
        checkVectors(els[0], model);
      } catch (e) {
        warnings.push('This backup does not start like firmware. Restoring it will leave the unit unable to start until you flash it again.');
      }
      if (modelId === 'H4') {
        warnings.push('A full restore writes every page, including the stock firmware calibration slot at 0x08023800.');
      }
      checks.push('Full backup of ' + formatBytes(totalBytes) + ' will be written back.');
    } else if (modelId === 'H4') {
      var partA = null;
      var partB = null;
      els.forEach(function (e) {
        if (e.address === model.flashStart) partA = e;
        else if (e.address === model.partB.start) partB = e;
        else throw DfuFileError('This H4 file writes somewhere other than the two DipStick parts. Do not use it.', 'h4-elements');
      });
      if (!partA) throw DfuFileError('This H4 file has no first part at 0x08000000. Do not use it.', 'h4-parta');
      if (!partB) {
        throw DfuFileError('This H4 file has only the first part of DipStick. Install the full .dfu from the release.', 'h4-partb');
      }
      if (partA.address + partA.data.length > model.stockSlot.start) {
        throw DfuFileError('The first part of this H4 file runs into the stock calibration slot at 0x08023800. Install the .dfu from the release.', 'h4-parta-range');
      }
      if (partB.address + partB.data.length > model.partB.end) {
        throw DfuFileError('The second part of this H4 file runs into DipStick\'s calibration slots. Install the .dfu from the release.', 'h4-partb-range');
      }
      pages.forEach(function (p) {
        var pageEnd = p + model.pageSize;
        if (pageEnd > model.stockSlot.start && p < model.stockSlot.end) {
          throw DfuFileError('Installing this file would erase part of the stock calibration slot (0x08023800 to 0x08028000). Nothing was changed.', 'h4-stock-slot');
        }
        if (pageEnd > model.dtSlots) {
          throw DfuFileError('Installing this file would erase into DipStick\'s calibration slots. Nothing was changed.', 'h4-dt-slots');
        }
      });
      checkVectors(partA, model);
      var build = checkPartB(partB, model);
      checks.push('Both parts are in the file.');
      checks.push('The stock calibration slot (0x08023800 to 0x08028000) is not erased.');
      checks.push('The second part is complete (build 0x' + ('00000000' + build.toString(16)).slice(-8) + ').');
    } else {
      if (els.length !== 1 || els[0].address !== model.flashStart) {
        throw DfuFileError('A 2.8" H file must start at 0x08000000.', 'h-address');
      }
      if (els[0].data.length === model.backupSize) {
        throw DfuFileError('This is a full backup, not a firmware file. Use "Put a backup back on the unit".', 'looks-like-backup');
      }
      checkVectors(els[0], model);
      checks.push('The file fits in the 2.8" H\'s 128 KB flash.');
      checks.push('Only the pages this file covers are erased.');
    }

    return {
      model: modelId,
      mode: mode,
      format: format,
      elements: els,
      pages: pages,
      totalBytes: totalBytes,
      warnings: warnings,
      checks: checks
    };
  }

  function rangesOfPages(pages, pageSize) {
    var ranges = [];
    pages.forEach(function (p) {
      var last = ranges[ranges.length - 1];
      if (last && p === last.end) last.end += pageSize;
      else ranges.push({ start: p, end: p + pageSize });
    });
    return ranges;
  }

  async function sha256Hex(input) {
    var bytes = toBytes(input);
    var subtle = root.crypto && root.crypto.subtle;
    if (!subtle) throw new Error('This browser cannot compute SHA-256. Use Chrome or Edge on https or localhost.');
    var digest = await subtle.digest('SHA-256', bytes);
    return Array.prototype.map.call(new Uint8Array(digest), function (b) {
      return ('0' + b.toString(16)).slice(-2);
    }).join('');
  }

  function formatBytes(n) {
    if (n < 1024) return n + ' bytes';
    if (n < 1048576) return (n / 1024).toFixed(n % 1024 ? 1 : 0) + ' KB';
    return (n / 1048576).toFixed(1) + ' MB';
  }

  function formatAddress(n) {
    return '0x' + ('00000000' + (n >>> 0).toString(16)).slice(-8);
  }

  var api = {
    MODELS: MODELS,
    DfuFileError: DfuFileError,
    crc32: crc32,
    dfuseCrc: dfuseCrc,
    parseDfuSe: parseDfuSe,
    buildDfuSe: buildDfuSe,
    elementsFromBin: elementsFromBin,
    detectFormat: detectFormat,
    modelFromMemoryName: modelFromMemoryName,
    planFor: planFor,
    pagesOf: pagesOf,
    rangesOfPages: rangesOfPages,
    checkVectors: checkVectors,
    checkPartB: checkPartB,
    sha256Hex: sha256Hex,
    formatBytes: formatBytes,
    formatAddress: formatAddress
  };
  root.DipStickDfuFile = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
