#!/usr/bin/env node
/*
 * Run the web flasher tests in Node: node webflasher/tests/run-node.js
 *
 * Part of DipStick. GPL-3.0-or-later; see LICENSE.
 */
'use strict';

var H = require('./harness.js');
require('../dfuse-file.js');
require('../dfu.js');
require('./mock-device.js');
require('./mock-usb.js');
require('./tests.js');

H.run(function (name, ok, error) {
  if (ok) {
    console.log('ok    ' + name);
  } else {
    console.log('FAIL  ' + name);
    console.log('      ' + error);
  }
}).then(function (results) {
  var failed = results.filter(function (r) { return !r.ok; }).length;
  console.log('');
  if (failed) {
    console.log('FAILED: ' + failed + ' of ' + results.length);
    process.exitCode = 1;
  } else {
    console.log('ALL PASSED (' + results.length + ')');
  }
}).catch(function (error) {
  console.error('The tests could not run:', error);
  process.exitCode = 1;
});
