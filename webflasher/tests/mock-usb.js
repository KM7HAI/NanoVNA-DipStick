/*
 * A simulated WebUSB device for the transport and descriptor tests.
 * It answers GET_DESCRIPTOR for a configuration and its DFU interface name,
 * and records the interface claims. The DFU commands are covered separately
 * by mock-device.js.
 *
 * Part of DipStick. GPL-3.0-or-later; see LICENSE.
 */
(function (root) {
  'use strict';

  function bytesView(bytes, length) {
    var n = Math.min(length, bytes.length);
    return new DataView(bytes.buffer, bytes.byteOffset, n);
  }

  function configDescriptor(hasDfu) {
    var bytes = new Uint8Array(hasDfu ? 27 : 18);
    var dv = new DataView(bytes.buffer);
    bytes[0] = 9; bytes[1] = 2;                 // configuration
    dv.setUint16(2, bytes.length, true);
    bytes[4] = 1;                               // bNumInterfaces
    bytes[5] = 1;                               // bConfigurationValue
    bytes[6] = 0;                               // iConfiguration
    bytes[7] = 0x80;                            // bus powered
    bytes[8] = 50;                              // 100 mA
    var at = 9;
    bytes[at] = 9; bytes[at + 1] = 4;           // interface
    bytes[at + 2] = 0;                          // bInterfaceNumber
    bytes[at + 3] = 0;                          // bAlternateSetting
    bytes[at + 4] = 0;                          // bNumEndpoints
    bytes[at + 5] = hasDfu ? 0xFE : 0xFF;       // application specific or vendor
    bytes[at + 6] = hasDfu ? 0x01 : 0x00;       // DFU subclass
    bytes[at + 7] = hasDfu ? 0x02 : 0x00;       // DFU mode
    bytes[at + 8] = 4;                          // iInterface
    if (!hasDfu) return bytes;
    at += 9;
    bytes[at] = 9; bytes[at + 1] = 0x21;        // DFU functional
    bytes[at + 2] = 0x0B;                       // will detach, manifest tolerant, DfuSe
    dv.setUint16(at + 3, 1000, true);           // wDetachTimeOut
    dv.setUint16(at + 5, 2048, true);           // wTransferSize
    dv.setUint16(at + 7, 0x011A, true);         // bcdDFUVersion
    return bytes;
  }

  function stringDescriptor(text) {
    var bytes = new Uint8Array(2 + text.length * 2);
    bytes[0] = bytes.length;
    bytes[1] = 3;
    for (var i = 0; i < text.length; i++) {
      bytes[2 + i * 2] = text.charCodeAt(i) & 0xFF;
      bytes[3 + i * 2] = text.charCodeAt(i) >>> 8;
    }
    return bytes;
  }

  function MockUsbDevice(memoryName, options) {
    options = options || {};
    this.memoryName = (memoryName === undefined || memoryName === null)
      ? '@Internal Flash  /0x08000000/128*0002Kg'
      : memoryName;
    this.hasDfu = options.hasDfu !== false;
    this.failOpen = !!options.failOpen;
    this.failClaim = !!options.failClaim;
    this.opened = false;
    this.closed = false;
    this.claimed = false;
    this.selectedAlternate = false;
    this.configuration = null;
    this.productName = 'STM32 BOOTLOADER';
    this.serialNumber = '';
    this.config = configDescriptor(this.hasDfu);
    var never = function () {};
    this.lost = new Promise(never);
  }

  MockUsbDevice.prototype.open = async function () {
    this.opened = true;
    if (this.failOpen) {
      var error = new Error('Access denied');
      error.name = 'SecurityError';
      throw error;
    }
  };

  MockUsbDevice.prototype.selectConfiguration = async function (value) {
    this.configuration = {
      configurationValue: value,
      interfaces: [{
        interfaceNumber: 0,
        alternates: [{
          alternateSetting: 0,
          interfaceClass: this.hasDfu ? 0xFE : 0xFF,
          interfaceSubclass: this.hasDfu ? 0x01 : 0x00,
          interfaceProtocol: this.hasDfu ? 0x02 : 0x00,
          interfaceName: null
        }]
      }]
    };
  };

  MockUsbDevice.prototype.claimInterface = async function (number) {
    if (number !== 0) throw new Error('the test device has only interface 0');
    if (this.failClaim) {
      var error = new Error('The device is already claimed');
      error.name = 'InvalidStateError';
      throw error;
    }
    this.claimed = true;
  };

  MockUsbDevice.prototype.selectAlternateInterface = async function (number, alternate) {
    if (number !== 0 || alternate !== 0) throw new Error('the test device has only alternate 0');
    this.selectedAlternate = true;
  };

  MockUsbDevice.prototype.releaseInterface = async function () {
    this.claimed = false;
  };

  MockUsbDevice.prototype.close = async function () {
    this.closed = true;
    this.opened = false;
  };

  MockUsbDevice.prototype.controlTransferIn = async function (setup, length) {
    if (setup.requestType === 'standard' && setup.recipient === 'device' && setup.request === 6) {
      var type = (setup.value >>> 8) & 0xFF;
      var index = setup.value & 0xFF;
      if (type === 2) {
        return { status: 'ok', data: bytesView(this.config, length) };
      }
      if (type === 3) {
        if (index === 0) {
          return { status: 'ok', data: bytesView(new Uint8Array([4, 3, 0x09, 0x04]), length) };
        }
        if (index === 4) {
          return { status: 'ok', data: bytesView(stringDescriptor(this.memoryName), length) };
        }
      }
    }
    return { status: 'stall', data: null };
  };

  MockUsbDevice.prototype.controlTransferOut = async function (setup, data) {
    return { status: 'ok', bytesWritten: data ? data.byteLength : 0 };
  };

  root.MockUsbDevice = MockUsbDevice;
  if (typeof module !== 'undefined' && module.exports) module.exports = MockUsbDevice;
})(typeof globalThis !== 'undefined' ? globalThis : this);
