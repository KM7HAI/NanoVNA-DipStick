/*
 * A simulated STM32 DFU unit for the flasher's tests. It understands the
 * same DfuSe commands as the real bootloader: set address (0x21), erase
 * page (0x41), data blocks with wValue 2, upload and DFU_DETACH.
 *
 * Part of DipStick. GPL-3.0-or-later; see LICENSE.
 */
(function (root) {
  'use strict';

  function toBytes(data) {
    if (!data) return new Uint8Array(0);
    if (data instanceof Uint8Array) return data;
    if (data.buffer) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    return Uint8Array.from(data);
  }

  function view(bytes) {
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  function MockTransport(options) {
    options = options || {};
    this.model = options.model || 'H4';
    this.info = {
      interfaceNumber: 0,
      alternateSetting: 0,
      transferSize: options.transferSize || 2048,
      detachTimeout: 1000,
      bcdDFUVersion: 0x011a,
      memoryName: options.memoryName || (this.model === 'H4'
        ? '@Internal Flash  /0x08000000/128*0002Kg'
        : '@Internal Flash  /0x08000000/064*0002Kg'),
      productName: 'STM32 BOOTLOADER',
      serialNumber: ''
    };
    this.flashStart = 0x08000000;
    this.pageSize = 0x800;
    this.size = this.model === 'H4' ? 0x40000 : 0x20000;
    this.memory = new Uint8Array(this.size).fill(0xFF);
    this.state = 2;          // dfuIDLE
    this.status = 0;
    this.pollTimeout = 0;
    this.address = this.flashStart;
    this.busyReads = 0;
    this.nextState = null;
    this.erasedPages = [];
    this.writes = [];
    this.commands = [];
    this.manifested = false;
    this.detached = false;
    this.closed = false;
    this.lost = false;
    this.failNextOut = false;
    this.failNextIn = false;
    this.corruptUpload = false;
    this.uploadCalls = 0;
  }

  MockTransport.prototype.fill = function (address, value, length) {
    var at = address - this.flashStart;
    this.memory.fill(value, at, at + length);
    return this;
  };

  MockTransport.prototype.setData = function (address, data) {
    this.memory.set(toBytes(data), address - this.flashStart);
    return this;
  };

  MockTransport.prototype.read = function (address, length) {
    var at = address - this.flashStart;
    return this.memory.slice(at, at + length);
  };

  MockTransport.prototype.statusBytes = function () {
    var bytes = new Uint8Array(6);
    bytes[0] = this.status;
    bytes[1] = this.pollTimeout & 0xFF;
    bytes[2] = (this.pollTimeout >>> 8) & 0xFF;
    bytes[3] = (this.pollTimeout >>> 16) & 0xFF;
    bytes[4] = this.state;
    bytes[5] = 0;
    return bytes;
  };

  MockTransport.prototype.busy = function (nextState) {
    this.state = 4; // dfuDNBUSY
    this.pollTimeout = 1;
    this.nextState = nextState;
    this.busyReads = 0;
  };

  /* Like WebUsbTransport: controlIn returns bytes; controlOut returns a count. */
  MockTransport.prototype.controlIn = async function (request, value, length) {
    if (request === 3) { // GETSTATUS
      if (this.failNextIn) {
        this.failNextIn = false;
        throw new Error('simulated read failure');
      }
      if (this.state === 4 && this.nextState !== null) {
        this.busyReads++;
        if (this.busyReads === 1) {
          return this.statusBytes();
        }
        this.state = this.nextState;
        this.nextState = null;
        return this.statusBytes();
      }
      return this.statusBytes();
    }
    if (request === 2) { // UPLOAD
      var offset = (value - 2) * this.info.transferSize;
      var at = this.address - this.flashStart + offset;
      if (at < 0 || at >= this.size) return new Uint8Array(0);
      var count = Math.min(length, this.size - at);
      this.uploadCalls++;
      this.state = 9; // dfuUPLOAD_IDLE
      var out = this.memory.slice(at, at + count);
      if (this.corruptUpload && out.length) out[0] = out[0] ^ 0xFF;
      return out;
    }
    if (request === 5) { // GETSTATE
      return new Uint8Array([this.state]);
    }
    throw new Error('simulated stall');
  };

  MockTransport.prototype.controlOut = async function (request, value, data) {
    var bytes = toBytes(data);
    if (this.failNextOut) {
      this.failNextOut = false;
      throw new Error('simulated write failure');
    }
    if (request === 1) { // DNLOAD
      if (value === 0) {
        if (bytes.length === 0) {
          this.manifested = true;
          this.commands.push('MANIFEST');
          this.state = 7; // dfuMANIFEST
          return 0;
        }
        if (bytes.length === 5 && bytes[0] === 0x21) {
          this.address = (bytes[1] | (bytes[2] << 8) | (bytes[3] << 16) | (bytes[4] << 24)) >>> 0;
          this.commands.push('SET_ADDRESS ' + this.address.toString(16));
          this.busy(2); // back to dfuIDLE
          return 5;
        }
        if (bytes.length === 5 && bytes[0] === 0x41) {
          var address = (bytes[1] | (bytes[2] << 8) | (bytes[3] << 16) | (bytes[4] << 24)) >>> 0;
          var page = address & ~(this.pageSize - 1);
          var at = page - this.flashStart;
          this.memory.fill(0xFF, at, at + this.pageSize);
          this.erasedPages.push(page);
          this.commands.push('ERASE ' + page.toString(16));
          this.busy(2);
          return 5;
        }
        throw new Error('simulated stall');
      }
      if (value === 2) {
        var target = this.address - this.flashStart;
        if (target < 0 || target + bytes.length > this.size) {
          throw new Error('simulated stall');
        }
        this.memory.set(bytes, target);
        this.writes.push({ address: this.address, length: bytes.length });
        this.address += bytes.length;
        this.state = 5; // dfuDNLOAD_IDLE
        return bytes.length;
      }
    }
    if (request === 4) { // CLRSTATUS
      this.status = 0;
      this.state = 2;
      return 0;
    }
    if (request === 6) { // ABORT
      this.state = 2;
      return 0;
    }
    if (request === 0) { // DETACH
      this.detached = true;
      this.state = 8; // dfuMANIFEST_WAIT_RESET
      return 0;
    }
    throw new Error('simulated stall');
  };

  MockTransport.prototype.close = async function () {
    this.closed = true;
  };

  root.MockTransport = MockTransport;
  if (typeof module !== 'undefined' && module.exports) module.exports = MockTransport;
})(typeof globalThis !== 'undefined' ? globalThis : this);
