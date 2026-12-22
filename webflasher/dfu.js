/*
 * DipStick web flasher: DFU 1.1 and DfuSe over WebUSB.
 *
 * Part of DipStick. This is free software under the GNU General Public
 * License, version 3 or later; see LICENSE in the repository root.
 *
 * This drives a NanoVNA's built-in STM32 update mode the same way dfu-util
 * does: DfuSe special commands (0x21 set address, 0x41 erase page), data
 * blocks with wValue 2, GETSTATUS polling, read-back and DFU_DETACH.
 * There is no mass erase here, and no option-byte access.
 */
(function (root) {
  'use strict';

  var DfuFile = root.DipStickDfuFile;
  if (!DfuFile && typeof require === 'function') {
    try { DfuFile = require('./dfuse-file.js'); } catch (e) { DfuFile = null; }
  }

  var USB_FILTER = { vendorId: 0x0483, productId: 0xDF11 };
  var DFU_CLASS = 0xFE;
  var DFU_SUBCLASS = 0x01;
  var DFU_FUNCTIONAL = 0x21;

  var DETACH = 0x00;
  var DNLOAD = 0x01;
  var UPLOAD = 0x02;
  var GETSTATUS = 0x03;
  var CLRSTATUS = 0x04;
  var GETSTATE = 0x05;
  var ABORT = 0x06;

  var STATE = {
    appIDLE: 0, appDETACH: 1, dfuIDLE: 2, dfuDNLOAD_SYNC: 3, dfuDNBUSY: 4,
    dfuDNLOAD_IDLE: 5, dfuMANIFEST_SYNC: 6, dfuMANIFEST: 7,
    dfuMANIFEST_WAIT_RESET: 8, dfuUPLOAD_IDLE: 9, dfuERROR: 10
  };

  var STATUS_NAMES = [
    'No error',
    'The file is not for this device',
    'The file failed a check on the device',
    'The device cannot write its memory',
    'Erasing failed',
    'The erased memory did not check out',
    'Programming failed',
    'The written memory did not verify',
    'The address is out of range',
    'The device did not receive all the data',
    'The device firmware is corrupt',
    'Vendor-specific error',
    'Unexpected USB reset',
    'Unexpected power-on reset',
    'Unknown error',
    'The unit stalled an unexpected request'
  ];

  var CONTROL_TIMEOUT = 10000;
  var STATUS_TIMEOUT = 20000;
  var POLL_CAP = 2000;

  function DfuError(message, code, detail) {
    var err = new Error(message);
    err.name = 'DfuError';
    err.code = code || 'dfu';
    err.detail = detail || '';
    return err;
  }

  function isDfuError(e) {
    return !!(e && e.name === 'DfuError');
  }

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  function withTimeout(promise, ms, message, code) {
    return new Promise(function (resolve, reject) {
      var settled = false;
      var timer = setTimeout(function () {
        if (settled) return;
        settled = true;
        reject(DfuError(message, code || 'timeout'));
      }, ms);
      Promise.resolve(promise).then(function (value) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      }, function (err) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  function bytesEqual(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  function le16(data, at) {
    return data[at] | (data[at + 1] << 8);
  }

  function statusName(value) {
    return STATUS_NAMES[value] || ('Unknown status ' + value);
  }

  function toArray(data) {
    if (!data) return new Uint8Array(0);
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }

  function clampTransferSize(size) {
    if (!size || !isFinite(size)) return 2048;
    if (size < 32 || size > 8192) return 2048;
    return (size & ~3) || 2048;
  }

  function findAlternate(device, interfaceNumber, alternateSetting) {
    if (!device.configuration) return null;
    var interfaces = device.configuration.interfaces || [];
    for (var i = 0; i < interfaces.length; i++) {
      if (interfaces[i].interfaceNumber !== interfaceNumber) continue;
      var alternates = interfaces[i].alternates || [];
      for (var a = 0; a < alternates.length; a++) {
        if (alternates[a].alternateSetting === alternateSetting) return alternates[a];
      }
    }
    return null;
  }

  /*
   * A WebUSB device with the DFU interface claimed. `info` is filled in by
   * open(): interface number, transfer size, detach timeout, memory layout
   * name (the 064 or 128 page-count string the Windows kits use) and so on.
   */
  function WebUsbTransport(device, options) {
    this.device = device;
    this.options = options || {};
    this.logFn = typeof this.options.log === 'function' ? this.options.log : null;
    this.info = null;
    this.interfaceNumber = 0;
    this.claimed = false;
    this.lost = false;
    this.stage = 'starting';
    var self = this;
    if (device.lost && typeof device.lost.then === 'function') {
      device.lost.then(function () { self.lost = true; }, function () { self.lost = true; });
    }
  }

  WebUsbTransport.prototype.note = function (level, message) {
    if (this.logFn) this.logFn(level, message);
  };

  WebUsbTransport.prototype.open = async function () {
    try {
      this.stage = 'opening the USB device';
      if (!this.device.opened) await this.device.open();
      this.note('info', 'USB device opened' + (this.device.productName ? ': ' + this.device.productName : '') + '.');

      this.stage = 'selecting the USB configuration';
      if (!this.device.configuration) {
        await this.device.selectConfiguration(1);
        this.note('info', 'Selected USB configuration 1.');
      } else {
        this.note('info', 'USB configuration ' + this.device.configuration.configurationValue + ' is already selected.');
      }

      this.stage = 'reading the USB configuration';
      var layout = await this.readConfiguration();
      if (!layout.dfu) {
        throw DfuError('This USB device has no DFU interface. Put the unit in update mode and try again.', 'no-dfu');
      }
      this.interfaceNumber = layout.dfu.number;
      this.claimed = false;

      this.stage = 'taking the DFU interface';
      try {
        await this.device.claimInterface(this.interfaceNumber);
        this.claimed = true;
        this.note('info', 'Claimed DFU interface ' + this.interfaceNumber + ', alternate ' + layout.dfu.alternate + '.');
      } catch (e) {
        var claim = DfuError('The browser could not take the unit. Close other tabs or programs that use it, unplug it and plug it in again.', 'claim',
          (e && e.name ? e.name + ': ' : '') + (e && e.message ? e.message : e));
        claim.stage = this.stage;
        throw claim;
      }

      this.stage = 'selecting the DFU alternate setting';
      try {
        await this.device.selectAlternateInterface(this.interfaceNumber, layout.dfu.alternate);
        this.note('info', 'Selected DFU alternate setting ' + layout.dfu.alternate + '.');
      } catch (e) {
        this.note('warn', 'Could not select the DFU alternate setting; carrying on: ' + (e && e.message ? e.message : e));
      }

      this.stage = 'reading the DFU interface name';
      var memoryName = null;
      if (layout.dfu.iInterface) {
        try {
          memoryName = await this.readString(layout.dfu.iInterface);
        } catch (e) {
          this.note('warn', 'Could not read the DFU interface name: ' + (e && e.message ? e.message : e));
        }
      }
      if (!memoryName) {
        var alt = findAlternate(this.device, this.interfaceNumber, layout.dfu.alternate);
        if (alt && alt.interfaceName) memoryName = alt.interfaceName;
      }
      this.note('info', 'DFU interface name: ' + (memoryName || 'not available') + '.');

      this.stage = 'reading the DFU details';
      var functional = layout.functional || {};
      if (!layout.functional) {
        this.note('warn', 'The DFU functional descriptor was not found; assuming 2048-byte blocks and a 1000 ms detach.');
      }
      this.info = {
        interfaceNumber: this.interfaceNumber,
        alternateSetting: layout.dfu.alternate,
        transferSize: clampTransferSize(functional.transferSize),
        detachTimeout: functional.detachTimeout || 1000,
        attributes: functional.attributes || 0,
        bcdDFUVersion: functional.bcdDFUVersion || 0,
        memoryName: memoryName || null,
        productName: this.device.productName || '',
        serialNumber: this.device.serialNumber || ''
      };
      this.note('info', 'DFU details: ' + this.info.transferSize + '-byte blocks, detach timeout ' +
        this.info.detachTimeout + ' ms, DFU version 0x' + ('0000' + (this.info.bcdDFUVersion || 0).toString(16)).slice(-4) + '.');
      return this.info;
    } catch (e) {
      var name = e && e.name ? e.name : 'Error';
      var message = e && e.message ? e.message : String(e);
      this.note('error', 'USB step failed while ' + this.stage + ': ' + name + ': ' + message);
      await this.close();
      if (isDfuError(e)) {
        if (!e.stage) e.stage = this.stage;
        if (!e.detail) e.detail = name + ': ' + message;
        throw e;
      }
      var wrapped = DfuError('Could not open the unit: ' + message, 'open', name + ' while ' + this.stage);
      wrapped.stage = this.stage;
      wrapped.originalName = name;
      throw wrapped;
    }
  };

  /* Read and parse the configuration descriptor, looking for DFU. */
  WebUsbTransport.prototype.readConfiguration = async function () {
    var layout = { dfu: null, functional: null };
    try {
      var header = await this.readDescriptor((2 << 8) | 0, 9);
      if (header && header.length >= 4) {
        var total = le16(header, 2);
        var raw = header;
        if (total > raw.length) raw = await this.readDescriptor((2 << 8) | 0, total);
        var current = null;
        var at = 0;
        while (at + 2 <= raw.length) {
          var length = raw[at];
          var type = raw[at + 1];
          if (length < 2 || at + length > raw.length) break;
          if (type === 4 && length >= 9) { // interface
            current = {
              number: raw[at + 2],
              alternate: raw[at + 3],
              classCode: raw[at + 5],
              subclass: raw[at + 6],
              iInterface: raw[at + 8]
            };
            if (current.classCode === DFU_CLASS && current.subclass === DFU_SUBCLASS) {
              if (!layout.dfu || (layout.dfu.alternate !== 0 && current.alternate === 0)) {
                layout.dfu = current;
              }
            }
          } else if (type === DFU_FUNCTIONAL && length >= 7 && current &&
                     current.classCode === DFU_CLASS && current.subclass === DFU_SUBCLASS) {
            layout.functional = {
              attributes: raw[at + 2],
              detachTimeout: le16(raw, at + 3),
              transferSize: le16(raw, at + 5),
              bcdDFUVersion: le16(raw, at + 7)
            };
          }
          at += length;
        }
        this.note('info', 'Read the USB configuration descriptor (' + raw.length + ' bytes).');
      } else {
        this.note('warn', 'The USB configuration descriptor was empty; using the browser\'s interface list.');
      }
    } catch (e) {
      this.note('warn', 'Could not read the USB configuration descriptor (' + (e && e.message ? e.message : e) +
        '); using the browser\'s interface list.');
    }
    if (!layout.dfu && this.device.configuration) {
      var interfaces = this.device.configuration.interfaces || [];
      for (var i = 0; i < interfaces.length; i++) {
        var alternates = interfaces[i].alternates || [];
        for (var a = 0; a < alternates.length; a++) {
          if (alternates[a].interfaceClass === DFU_CLASS && alternates[a].interfaceSubclass === DFU_SUBCLASS) {
            layout.dfu = {
              number: interfaces[i].interfaceNumber,
              alternate: alternates[a].alternateSetting,
              iInterface: 0
            };
            if (alternates[a].alternateSetting === 0) break;
          }
        }
        if (layout.dfu && layout.dfu.alternate === 0) break;
      }
      if (layout.dfu) {
        this.note('info', 'The browser lists DFU interface ' + layout.dfu.number + ', alternate ' +
          layout.dfu.alternate + '.');
      }
    }
    if (!layout.dfu) this.note('warn', 'No DFU interface was found in the USB configuration or the browser\'s list.');
    return layout;
  };

  WebUsbTransport.prototype.readDescriptor = async function (value, length) {
    var result = await withTimeout(
      this.device.controlTransferIn({
        requestType: 'standard',
        recipient: 'device',
        request: 6, // GET_DESCRIPTOR
        value: value,
        index: 0
      }, length),
      CONTROL_TIMEOUT,
      'The unit stopped answering while the browser read its USB details.',
      'descriptor-timeout'
    );
    if (result.status !== 'ok') {
      throw DfuError('The unit refused a USB descriptor request (' + result.status + ').', 'descriptor');
    }
    return toArray(result.data);
  };

  WebUsbTransport.prototype.readString = async function (index) {
    var value = (3 << 8) | index;
    var attempt = async function (langID) {
      var result = await withTimeout(
        this.device.controlTransferIn({
          requestType: 'standard',
          recipient: 'device',
          request: 6,
          value: value,
          index: langID
        }, 255),
        CONTROL_TIMEOUT,
        'The unit stopped answering while the browser read its name.',
        'string-timeout'
      );
      if (result.status !== 'ok') return null;
      return toArray(result.data);
    };
    var data = null;
    try { data = await attempt.call(this, 0x0409); } catch (e) { data = null; }
    if (!data || data.length < 4) {
      try {
        var langs = await withTimeout(
          this.device.controlTransferIn({
            requestType: 'standard',
            recipient: 'device',
            request: 6,
            value: 0x0300,
            index: 0
          }, 255), CONTROL_TIMEOUT, 'No language list', 'string-timeout');
        if (langs.status === 'ok') {
          var ld = toArray(langs.data);
          if (ld.length >= 4) data = await attempt.call(this, le16(ld, 2));
        }
      } catch (e) { data = null; }
    }
    if (!data || data.length < 2) return null;
    var count = Math.floor(Math.min(data[0], data.length) / 2) - 1;
    var out = '';
    for (var i = 0; i < count; i++) {
      var c = data[2 + i * 2] | (data[3 + i * 2] << 8);
      if (c) out += String.fromCharCode(c);
    }
    return out;
  };

  /* A class request to the DFU interface, with a time limit. */
  WebUsbTransport.prototype.controlIn = async function (request, value, length) {
    var result;
    try {
      result = await withTimeout(
        this.device.controlTransferIn({
          requestType: 'class',
          recipient: 'interface',
          request: request,
          value: value,
          index: this.interfaceNumber
        }, length),
        CONTROL_TIMEOUT,
        'The unit stopped answering. Unplug it, put it back in update mode and try again. A USB 2 hub often helps.',
        'timeout'
      );
    } catch (e) {
      throw isDfuError(e) ? e : DfuError('The USB transfer failed. Unplug the unit, put it back in update mode and try again.', 'usb', e && e.message);
    }
    if (result.status !== 'ok') {
      throw DfuError('The unit refused a request (' + result.status + '). Put it in update mode and try again.', 'transfer', result.status);
    }
    return toArray(result.data);
  };

  WebUsbTransport.prototype.controlOut = async function (request, value, data) {
    var bytes = data || new Uint8Array(0);
    var result;
    try {
      result = await withTimeout(
        this.device.controlTransferOut({
          requestType: 'class',
          recipient: 'interface',
          request: request,
          value: value,
          index: this.interfaceNumber
        }, bytes),
        CONTROL_TIMEOUT,
        'The unit stopped answering. Unplug it, put it back in update mode and try again. A USB 2 hub often helps.',
        'timeout'
      );
    } catch (e) {
      throw isDfuError(e) ? e : DfuError('The USB transfer failed. Unplug the unit, put it back in update mode and try again.', 'usb', e && e.message);
    }
    if (result.status !== 'ok') {
      throw DfuError('The unit refused a request (' + result.status + '). Put it in update mode and try again.', 'transfer', result.status);
    }
    return result.bytesWritten;
  };

  WebUsbTransport.prototype.close = async function () {
    try {
      if (this.claimed && this.device.opened) await this.device.releaseInterface(this.interfaceNumber);
    } catch (e) { /* The unit may already be gone. */ }
    this.claimed = false;
    try {
      if (this.device.opened) await this.device.close();
    } catch (e) { /* The unit may already be gone. */ }
  };

  /*
   * DFU/DfuSe operations on a transport. The transport only needs the three
   * methods above, so the tests can use a simulated unit in its place.
   */
  function DfuEngine(transport, options) {
    this.transport = transport;
    this.info = transport.info || {};
    this.transferSize = clampTransferSize(this.info.transferSize);
    this.detachTimeout = this.info.detachTimeout || 1000;
    this.options = options || {};
    this.cancelled = false;
  }

  DfuEngine.prototype.log = function (level, message) {
    if (typeof this.options.log === 'function') this.options.log(level, message);
  };

  DfuEngine.prototype.progress = function (phase, done, total) {
    if (typeof this.options.onProgress === 'function') {
      this.options.onProgress({ phase: phase, done: done, total: total });
    }
  };

  DfuEngine.prototype.checkCancelled = function () {
    if (this.cancelled) throw DfuError('Stopped at your request. The unit is still in update mode; install again when you are ready.', 'cancelled');
  };

  DfuEngine.prototype.status = async function () {
    var data = await this.transport.controlIn(GETSTATUS, 0, 6);
    if (data.length < 6) throw DfuError('The unit sent a short status answer.', 'status');
    return {
      status: data[0],
      pollTimeout: data[1] | (data[2] << 8) | (data[3] << 16),
      state: data[4],
      iString: data[5]
    };
  };

  DfuEngine.prototype.statusError = function (st, what) {
    var message = 'The unit reported an error while ' + what + ': ' + statusName(st.status) +
      ' (state ' + st.state + ').';
    if (st.status === 0 && st.state === STATE.dfuERROR) {
      message = 'The unit is in its error state after ' + what + '. Unplug it, put it back in update mode and try again.';
    }
    return DfuError(message, 'device-status', 'status=' + st.status + ' state=' + st.state);
  };

  DfuEngine.prototype.waitFor = async function (states, what) {
    var deadline = Date.now() + (this.options.statusTimeout || STATUS_TIMEOUT);
    var st = await this.status();
    for (;;) {
      if (st.state === STATE.dfuERROR) throw this.statusError(st, what);
      if (states.indexOf(st.state) >= 0) {
        if (st.status !== 0) throw this.statusError(st, what);
        return st;
      }
      if (Date.now() >= deadline) {
        throw DfuError('The unit did not finish ' + what + ' in time. Unplug it, put it back in update mode and try again.', 'status-timeout',
          'state=' + st.state);
      }
      await sleep(Math.max(1, Math.min(POLL_CAP, st.pollTimeout || 10)));
      st = await this.status();
    }
  };

  DfuEngine.prototype.commandDone = async function (what) {
    var st = await this.status();
    if (st.state === STATE.dfuERROR) throw this.statusError(st, what);
    if (st.state === STATE.dfuDNBUSY) {
      await sleep(Math.max(1, Math.min(POLL_CAP, st.pollTimeout || 10)));
      return this.waitFor([STATE.dfuIDLE, STATE.dfuDNLOAD_IDLE, STATE.dfuMANIFEST, STATE.dfuMANIFEST_WAIT_RESET], what);
    }
    return this.waitFor([STATE.dfuIDLE, STATE.dfuDNLOAD_IDLE, STATE.dfuMANIFEST, STATE.dfuMANIFEST_WAIT_RESET], what);
  };

  DfuEngine.prototype.clearStatus = async function () {
    try {
      await this.transport.controlOut(CLRSTATUS, 0, new Uint8Array(0));
    } catch (e) { /* The unit may reset itself. */ }
    await sleep(20);
  };

  DfuEngine.prototype.toIdle = async function (what) {
    var st = await this.status();
    if (st.state === STATE.dfuERROR) {
      await this.clearStatus();
      st = await this.status();
    }
    if (st.state === STATE.dfuMANIFEST_WAIT_RESET) {
      throw DfuError('The unit is restarting. Unplug it and switch it off and on.', 'restarting');
    }
    if (st.state === STATE.dfuIDLE) return st;
    try {
      await this.transport.controlOut(ABORT, 0, new Uint8Array(0));
    } catch (e) { /* Poll below. */ }
    await sleep(20);
    st = await this.status();
    if (st.state === STATE.dfuIDLE) return st;
    if (st.state === STATE.dfuERROR) {
      await this.clearStatus();
      st = await this.status();
      if (st.state === STATE.dfuIDLE) return st;
    }
    throw DfuError('The unit is not ready to be used (state ' + st.state + '). Unplug it, put it back in update mode and try again.', 'not-idle');
  };

  DfuEngine.prototype.special = async function (command, address, what) {
    await this.toIdle(what);
    var payload = new Uint8Array(5);
    payload[0] = command;
    payload[1] = address & 0xFF;
    payload[2] = (address >>> 8) & 0xFF;
    payload[3] = (address >>> 16) & 0xFF;
    payload[4] = (address >>> 24) & 0xFF;
    await this.transport.controlOut(DNLOAD, 0, payload);
    return this.commandDone(what);
  };

  DfuEngine.prototype.setAddress = function (address) {
    return this.special(0x21, address, 'setting the write address');
  };

  DfuEngine.prototype.erasePage = function (address) {
    return this.special(0x41, address, 'erasing a flash page');
  };

  DfuEngine.prototype.writeChunk = async function (data, what) {
    await this.transport.controlOut(DNLOAD, 2, data);
    return this.waitFor([STATE.dfuDNLOAD_IDLE, STATE.dfuMANIFEST], what || 'writing a block');
  };

  DfuEngine.prototype.manifest = async function () {
    try {
      await this.transport.controlOut(DNLOAD, 0, new Uint8Array(0));
    } catch (e) {
      if (this.transport.lost) return null;
      // The bytes have already been written and checked. A missed manifest
      // only means the unit will need switching off and on after the install,
      // so it is a warning, not a failed install.
      this.log('warn', 'The unit did not take the finish request: ' + (e.message || e));
      return null;
    }
    var deadline = Date.now() + (this.options.statusTimeout || STATUS_TIMEOUT);
    try {
      var st = await this.status();
      while (Date.now() < deadline) {
        if (st.state === STATE.dfuMANIFEST || st.state === STATE.dfuMANIFEST_WAIT_RESET ||
            st.state === STATE.dfuIDLE) {
          if (st.status !== 0) this.log('warn', 'The unit reported ' + statusName(st.status) + ' while finishing.');
          return st;
        }
        if (st.state === STATE.dfuERROR) throw this.statusError(st, 'finishing the install');
        await sleep(Math.max(1, Math.min(POLL_CAP, st.pollTimeout || 10)));
        st = await this.status();
      }
    } catch (e) {
      if (this.transport.lost) return null;
      this.log('warn', 'The unit did not confirm that it finished: ' + (e.message || e));
      return null;
    }
    return null;
  };

  DfuEngine.prototype.readRange = async function (address, length, onProgress, label) {
    var self = this;
    if (!length) return new Uint8Array(0);
    var attempt = async function () {
      await self.toIdle(label || 'reading memory');
      await self.setAddress(address);
      // DfuSe uploads are made from dfuIDLE; the set-address command leaves
      // the unit in its download state, so ask it to leave that first.
      try { await self.transport.controlOut(ABORT, 0, new Uint8Array(0)); } catch (e) { /* Poll below. */ }
      var st = await self.status();
      if (st.state !== STATE.dfuIDLE) {
        await sleep(20);
        try { await self.transport.controlOut(ABORT, 0, new Uint8Array(0)); } catch (e) { /* Poll below. */ }
        st = await self.status();
        if (st.state !== STATE.dfuIDLE) {
          throw DfuError('The unit would not start sending its memory (state ' + st.state + '). Put it back in update mode and try again.', 'upload-idle');
        }
      }
      var out = new Uint8Array(length);
      var done = 0;
      var transaction = 2;
      while (done < length) {
        self.checkCancelled();
        var want = Math.min(self.transferSize, length - done);
        var chunk = await self.transport.controlIn(UPLOAD, transaction++, want);
        if (!chunk.length) {
          throw DfuError('The unit stopped sending its memory at ' + DfuFile.formatAddress(address + done) + '. Put it back in update mode and try again.', 'upload-short');
        }
        if (chunk.length > want) chunk = chunk.subarray(0, want);
        out.set(chunk, done);
        done += chunk.length;
        if (typeof onProgress === 'function') onProgress(done, length);
      }
      try { await self.transport.controlOut(ABORT, 0, new Uint8Array(0)); } catch (e) { /* Leaving is fine. */ }
      return out;
    };

    var lastError = null;
    for (var attemptNo = 1; attemptNo <= 3; attemptNo++) {
      try {
        return await attempt();
      } catch (e) {
        lastError = e;
        if (e && e.code === 'cancelled') throw e;
        if (attemptNo < 3) {
          this.log('warn', 'The read stopped; trying it again (' + attemptNo + ' of 3).');
          await sleep(250);
        }
      }
    }
    throw lastError;
  };

  DfuEngine.prototype.backup = function (address, length, onProgress) {
    return this.readRange(address, length, onProgress, 'reading the backup');
  };

  DfuEngine.prototype.writeAt = async function (address, data) {
    var lastError = null;
    for (var attemptNo = 1; attemptNo <= 3; attemptNo++) {
      this.checkCancelled();
      try {
        await this.setAddress(address);
        await this.writeChunk(data, 'writing ' + DfuFile.formatAddress(address));
        return;
      } catch (e) {
        lastError = e;
        if (e && e.code === 'cancelled') throw e;
        if (attemptNo < 3) {
          this.log('warn', 'A block did not go through; trying it again (' + attemptNo + ' of 3).');
          await sleep(250);
          try { await this.toIdle('recovering'); } catch (recoverError) { /* The retry will say what is wrong. */ }
        }
      }
    }
    throw lastError;
  };

  function firstDifference(a, b) {
    var n = Math.min(a.length, b.length);
    for (var i = 0; i < n; i++) if (a[i] !== b[i]) return i;
    return a.length === b.length ? -1 : n;
  }

  /*
   * Erase only the pages the plan needs, write the elements in the same
   * chunk order dfu-util uses, read every element back, then read any extra
   * ranges the caller asked for (the H4 stock calibration slot) before
   * finishing the install.
   */
  DfuEngine.prototype.flash = async function (plan, options) {
    options = options || {};
    var self = this;
    var model = DfuFile.MODELS[plan.model];
    var pageSize = (model && model.pageSize) || 0x800;
    var erased = {};
    var pagesDone = 0;
    var totalPages = plan.pages.length;
    var written = 0;
    var totalBytes = plan.totalBytes;

    this.log('info', 'Writing ' + DfuFile.formatBytes(totalBytes) + ' in ' + plan.elements.length + ' part(s).');
    for (var ei = 0; ei < plan.elements.length; ei++) {
      var element = plan.elements[ei];
      for (var off = 0; off < element.data.length; off += this.transferSize) {
        this.checkCancelled();
        var chunk = element.data.subarray(off, Math.min(off + this.transferSize, element.data.length));
        var chunkAddress = element.address + off;
        var chunkPages = DfuFile.pagesOf([{ address: chunkAddress, data: chunk }], pageSize);
        for (var pi = 0; pi < chunkPages.length; pi++) {
          var page = chunkPages[pi];
          if (erased[page]) continue;
          await this.erasePage(page);
          erased[page] = true;
          pagesDone++;
          this.progress('erase', pagesDone, totalPages);
        }
        await this.writeAt(chunkAddress, chunk);
        written += chunk.length;
        this.progress('write', written, totalBytes);
      }
    }

    this.log('info', 'Checking what was written.');
    await this.toIdle('checking the write');
    var checked = 0;
    for (var vi = 0; vi < plan.elements.length; vi++) {
      var el = plan.elements[vi];
      var base = checked;
      var back = await this.readRange(el.address, el.data.length, function (done) {
        self.progress('verify', base + done, totalBytes);
      }, 'reading back the firmware');
      var difference = firstDifference(back, el.data);
      if (difference >= 0) {
        throw DfuError('The unit did not read back the same firmware (first difference at ' +
          DfuFile.formatAddress(el.address + difference) + '). Put it back in update mode and install again.', 'verify');
      }
      checked += el.data.length;
      this.progress('verify', checked, totalBytes);
    }

    var extraReads = [];
    if (options.extraReads && options.extraReads.length) {
      for (var ri = 0; ri < options.extraReads.length; ri++) {
        var extra = options.extraReads[ri];
        try {
          var value = await this.readRange(extra.address, extra.length, null, 'checking ' + (extra.label || 'the area'));
          extraReads.push({ address: extra.address, data: value, label: extra.label || '' });
        } catch (e) {
          // The firmware itself has already been written and checked. A
          // failed read of a surrounding area is a skipped check, not a
          // failed install (the Windows kits treat it the same way).
          this.log('warn', 'Could not read ' + (extra.label || 'an area') + ' back: ' + (e.message || e));
          extraReads.push({ address: extra.address, data: null, label: extra.label || '', error: e.message || String(e) });
        }
      }
    }

    this.log('info', 'Finished. Asking the unit to restart.');
    try {
      // DfuSe manifestation is a zero-length download; WebDFU points the
      // address at the start of the image first, so do the same.
      await this.setAddress(plan.elements[0].address);
    } catch (e) {
      this.log('warn', 'Could not set the address for the finish request: ' + (e.message || e));
    }
    await this.manifest();
    return { written: written, checked: checked, extraReads: extraReads };
  };

  DfuEngine.prototype.detach = async function () {
    try {
      await this.transport.controlOut(DETACH, this.detachTimeout, new Uint8Array(0));
      return true;
    } catch (e) {
      if (this.transport.lost) return true;
      this.log('warn', 'The restart request did not go through: ' + (e.message || e));
      return false;
    }
  };

  DfuEngine.prototype.identify = function () {
    return DfuFile ? DfuFile.modelFromMemoryName(this.info.memoryName) : null;
  };

  DfuEngine.prototype.describe = function () {
    return {
      product: this.info.productName || '',
      memory: this.info.memoryName || '',
      transferSize: this.transferSize,
      detachTimeout: this.detachTimeout,
      bcdDFUVersion: this.info.bcdDFUVersion || 0
    };
  };

  async function openDevice(device, options) {
    var transport = new WebUsbTransport(device, options);
    await transport.open();
    return transport;
  }

  var api = {
    USB_FILTER: USB_FILTER,
    STATE: STATE,
    DfuError: DfuError,
    WebUsbTransport: WebUsbTransport,
    DfuEngine: DfuEngine,
    openDevice: openDevice,
    bytesEqual: bytesEqual,
    sleep: sleep
  };
  root.DipStickDfu = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
