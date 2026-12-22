/*
 * A very small test harness that runs in a browser and in Node.
 * Part of DipStick. GPL-3.0-or-later; see LICENSE.
 */
(function (root) {
  'use strict';

  var tests = [];

  function test(name, fn) {
    tests.push({ name: name, fn: fn });
  }

  function assert(condition, message) {
    if (!condition) throw new Error(message || 'assertion failed');
  }

  function equal(actual, expected, message) {
    var a = JSON.stringify(actual);
    var b = JSON.stringify(expected);
    if (a !== b) throw new Error((message || 'values differ') + ': got ' + a + ', expected ' + b);
  }

  function throws(fn, code, message) {
    try {
      fn();
    } catch (e) {
      if (code && e.code !== code) {
        throw new Error((message || 'wrong error') + ': got code ' + e.code + ' (' + e.message + ')');
      }
      return e;
    }
    throw new Error((message || 'expected an error') + ', but nothing was thrown');
  }

  async function throwsAsync(fn, code, message) {
    try {
      await fn();
    } catch (e) {
      if (code && e.code !== code) {
        throw new Error((message || 'wrong error') + ': got code ' + e.code + ' (' + e.message + ')');
      }
      return e;
    }
    throw new Error((message || 'expected an error') + ', but nothing was thrown');
  }

  async function run(reporter) {
    var results = [];
    for (var i = 0; i < tests.length; i++) {
      var item = tests[i];
      try {
        await item.fn();
        results.push({ name: item.name, ok: true });
        if (reporter) reporter(item.name, true, '');
      } catch (e) {
        results.push({ name: item.name, ok: false, error: e && (e.stack || e.message || String(e)) });
        if (reporter) reporter(item.name, false, e && (e.message || String(e)));
      }
    }
    return results;
  }

  root.TestHarness = { test: test, assert: assert, equal: equal, throws: throws, throwsAsync: throwsAsync, run: run, tests: tests };
  if (typeof module !== 'undefined' && module.exports) module.exports = root.TestHarness;
})(typeof globalThis !== 'undefined' ? globalThis : this);
