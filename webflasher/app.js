/*
 * DipStick web flasher UI and install flow.
 *
 * Part of DipStick. This is free software under the GNU General Public
 * License, version 3 or later; see LICENSE in the repository root.
 *
 * The browser asks for a backup before it erases anything, checks the file
 * before it writes, reads every byte back afterwards, and asks the unit to
 * restart. Nothing is uploaded anywhere.
 */
(function () {
  'use strict';

  var DF = window.DipStickDfuFile;
  var D = window.DipStickDfu;
  var MODELS = DF.MODELS;
  var FLASH_START = 0x08000000;

  var state = {
    unit: 'H4',
    manifest: null,
    manifestGenerated: '',
    manifestError: '',
    shows: { H4: false, H: false, FV2: false, FV3: false },
    selection: null,
    connected: false,
    device: null,
    transport: null,
    engine: null,
    detected: null,
    busy: false,
    done: false,
    backup: null,
    backupSaved: false,
    log: []
  };

  function $(id) { return document.getElementById(id); }

  function clear(node) {
    while (node && node.firstChild) node.removeChild(node.firstChild);
  }

  function make(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function add(parent) {
    for (var i = 1; i < arguments.length; i++) {
      var child = arguments[i];
      if (child === null || child === undefined) continue;
      parent.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    }
    return parent;
  }

  function nowLabel() {
    var d = new Date();
    return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2) + ':' + ('0' + d.getSeconds()).slice(-2);
  }

  function timestamp() {
    var d = new Date();
    return d.getFullYear() +
      ('0' + (d.getMonth() + 1)).slice(-2) +
      ('0' + d.getDate()).slice(-2) + '-' +
      ('0' + d.getHours()).slice(-2) +
      ('0' + d.getMinutes()).slice(-2) +
      ('0' + d.getSeconds()).slice(-2);
  }

  function dateOnly(value) {
    if (!value) return '';
    var d = new Date(value);
    if (isNaN(d.getTime())) return value;
    return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  }

  function shortHash(hash) {
    return hash ? hash.slice(0, 12) + '...' + hash.slice(-8) : '';
  }

  function messageOf(error) {
    if (!error) return 'Unknown error.';
    if (error.name === 'AbortError') return 'Cancelled.';
    if (error.name === 'NotFoundError') return 'The unit was not found. Unplug it, put it back in update mode and try again.';
    if (error.name === 'SecurityError') {
      return 'The browser was not allowed to use the unit. On Windows, install the WinUSB driver with Zadig (STM32 BOOTLOADER). On Linux, add the udev rule under "If it does not work".';
    }
    if (error.name === 'NetworkError' || error.name === 'InvalidStateError') {
      return 'The USB connection was lost. Unplug the unit, put it back in update mode and try again. A USB 2 hub often helps.';
    }
    if (error instanceof TypeError && /fetch|network/i.test(error.message || '')) {
      return 'Could not download the firmware file. Check the connection and try again.';
    }
    return error.message || String(error);
  }

  function hex4(value) {
    return '0x' + ('0000' + Number(value || 0).toString(16)).slice(-4);
  }

  function describeUsbError(error) {
    if (!error) return 'Unknown error.';
    var name = error.name || 'Error';
    var message = error.message || String(error);
    var detail = error.detail ? ' [' + error.detail + ']' : '';
    var text = message + detail;
    var hay = (name + ' ' + message + ' ' + (error.detail || '')).toLowerCase();
    if (name === 'SecurityError' || hay.indexOf('access denied') >= 0 || hay.indexOf('permission') >= 0) {
      text += ' On Windows the unit needs the WinUSB driver: run Zadig, pick STM32 BOOTLOADER, choose WinUSB and click Install Driver. On Linux add the udev rule under "If it does not work".';
    } else if (name === 'InvalidStateError' || hay.indexOf('already open') >= 0 ||
               hay.indexOf('already claimed') >= 0 || hay.indexOf('in use') >= 0) {
      text += ' Close other tabs of this page, dfu-util, STM32CubeProgrammer and any other program that may hold the unit, then unplug it and plug it in again.';
    } else if (name === 'NotFoundError') {
      text += ' Put it back in update mode and try again.';
    }
    return text;
  }

  function log(level, message) {
    var line = '[' + nowLabel() + '] ' + level.toUpperCase() + ': ' + message;
    state.log.push(line);
    if (state.log.length > 800) state.log.splice(0, state.log.length - 800);
    var pre = $('log');
    if (pre) {
      pre.textContent = state.log.join('\n');
      pre.scrollTop = pre.scrollHeight;
    }
    if (level === 'error') console.error(message);
    else if (level === 'warn') console.warn(message);
    else console.log(message);
  }

  function showError(message) {
    var box = $('error-box');
    var text = $('error-text');
    if (box && text) {
      text.textContent = message;
      box.hidden = false;
      var details = document.querySelector('.log-details');
      if (details) details.open = true;
      if (box.scrollIntoView) box.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    log('error', message);
  }

  function clearError() {
    var box = $('error-box');
    if (box) box.hidden = true;
  }

  function setStatus(id, text, kind) {
    var node = $(id);
    if (!node) return;
    node.textContent = text;
    node.className = 'status' + (kind ? ' ' + kind : '');
  }

  function phaseLabel(phase) {
    return {
      download: 'Downloading the firmware',
      backup: 'Reading the backup',
      save: 'Saving the backup',
      erase: 'Erasing flash pages',
      write: 'Writing the firmware',
      verify: 'Reading every byte back',
      check: 'Checking the result'
    }[phase] || 'Working';
  }

  function setProgress(phase, done, total) {
    var pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
    var bar = $('progress-bar');
    if (bar) bar.style.width = pct + '%';
    var wrap = document.querySelector('.progress');
    if (wrap) wrap.setAttribute('aria-valuenow', String(pct));
    var text = phaseLabel(phase);
    if (phase === 'erase') text = 'Erasing: page ' + done + ' of ' + total + ' (' + pct + '%)';
    else if (phase === 'write') text = 'Writing: ' + DF.formatBytes(done) + ' of ' + DF.formatBytes(total) + ' (' + pct + '%)';
    else if (phase === 'verify') text = 'Reading back: ' + DF.formatBytes(done) + ' of ' + DF.formatBytes(total) + ' (' + pct + '%)';
    else if (phase === 'backup') text = 'Reading the backup: ' + DF.formatBytes(done) + ' of ' + DF.formatBytes(total) + ' (' + pct + '%)';
    else if (phase === 'download') text = 'Downloading: ' + DF.formatBytes(done) + ' of ' + DF.formatBytes(total) + ' (' + pct + '%)';
    else text += ' (' + pct + '%)';
    var status = $('progress-text');
    if (status) status.textContent = text;
  }

  function progressDone(message) {
    var bar = $('progress-bar');
    if (bar) bar.style.width = '100%';
    var wrap = document.querySelector('.progress');
    if (wrap) wrap.setAttribute('aria-valuenow', '100');
    var status = $('progress-text');
    if (status) status.textContent = message || 'Done.';
  }

  function resetProgress() {
    var bar = $('progress-bar');
    if (bar) bar.style.width = '0%';
    var wrap = document.querySelector('.progress');
    if (wrap) wrap.setAttribute('aria-valuenow', '0');
    var status = $('progress-text');
    if (status) status.textContent = 'Waiting.';
  }

  function askConfirm(title, paragraphs, okLabel, danger) {
    return new Promise(function (resolve) {
      var dialog = $('confirm');
      if (!dialog || typeof dialog.showModal !== 'function') {
        resolve(window.confirm(title + '\n\n' + paragraphs.join('\n\n')));
        return;
      }
      $('confirm-title').textContent = title;
      var body = $('confirm-body');
      clear(body);
      paragraphs.forEach(function (text) {
        body.appendChild(make('p', '', text));
      });
      var ok = $('confirm-ok');
      ok.textContent = okLabel || 'Continue';
      ok.className = danger ? 'danger' : 'primary';
      var onClose = function () {
        dialog.removeEventListener('close', onClose);
        resolve(dialog.returnValue === 'ok');
      };
      dialog.addEventListener('close', onClose);
      dialog.returnValue = '';
      dialog.showModal();
    });
  }

  function chooseSaveHandle(name, extension) {
    if (!window.showSaveFilePicker) return Promise.resolve({ handle: null, cancelled: false });
    return window.showSaveFilePicker({
      suggestedName: name,
      types: [{ description: 'Binary file', accept: { 'application/octet-stream': [extension] } }]
    }).then(function (handle) {
      return { handle: handle, cancelled: false };
    }, function (error) {
      if (error && error.name === 'AbortError') return { handle: null, cancelled: true };
      throw error;
    });
  }

  async function writeHandle(handle, bytes, verify) {
    var writable = await handle.createWritable();
    await writable.write(bytes);
    await writable.close();
    if (verify) {
      var saved = await handle.getFile();
      var back = new Uint8Array(await saved.arrayBuffer());
      if (!D.bytesEqual(back, bytes)) {
        throw new Error('The saved file did not read back the same. Keep it, and save the backup again.');
      }
    }
    return handle.getFile();
  }

  function downloadBlob(name, bytes) {
    var blob = new Blob([bytes], { type: 'application/octet-stream' });
    var url = URL.createObjectURL(blob);
    var link = document.createElement('a');
    link.href = url;
    link.download = name;
    link.rel = 'noopener';
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 60000);
  }

  async function readBytes(file) {
    if (file.arrayBuffer) return new Uint8Array(await file.arrayBuffer());
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { resolve(new Uint8Array(reader.result)); };
      reader.onerror = function () { reject(reader.error || new Error('Could not read the file.')); };
      reader.readAsArrayBuffer(file);
    });
  }

  function safeUrl(value) {
    try {
      var url = new URL(value, window.location.href);
      if (url.protocol === 'https:' || url.protocol === 'http:') return url.href;
    } catch (e) { /* Not a URL. */ }
    return null;
  }

  function validEntry(entry) {
    if (!entry || typeof entry !== 'object') return false;
    if (['H4', 'H', 'FV2', 'FV3'].indexOf(entry.model) < 0) return false;
    if (typeof entry.file !== 'string' || !/^[A-Za-z0-9._-]+$/.test(entry.file)) return false;
    if (!entry.size || entry.size < 1) return false;
    if (typeof entry.sha256 !== 'string' || !/^[0-9a-fA-F]{64}$/.test(entry.sha256)) return false;
    if (entry.model === 'H4' && !/\.dfu$/i.test(entry.file)) return false;
    if (entry.model !== 'H4' && !/\.bin$/i.test(entry.file)) return false;
    return true;
  }

  async function loadManifest() {
    setStatus('manifest-status', 'Loading the firmware list...');
    try {
      var response = await fetch('firmware/manifest.json', { cache: 'no-store' });
      if (!response.ok) throw new Error('HTTP ' + response.status + ' for firmware/manifest.json');
      var data = await response.json();
      if (!data || !Array.isArray(data.builds)) throw new Error('The firmware list is not in the expected form.');
      var builds = data.builds.filter(validEntry);
      state.manifest = {
        schema: data.schema || 1,
        generated: data.generated || '',
        repo: data.repo || '',
        builds: builds
      };
      state.manifestGenerated = data.generated || '';
      state.manifestError = '';
      log('info', 'Firmware list loaded: ' + builds.length + ' builds, generated ' + (data.generated || 'unknown') + '.');
      setStatus('manifest-status', 'Firmware list: ' + builds.length + ' builds, generated ' +
        (dateOnly(data.generated) || 'unknown') + '. Every file is checked against its SHA-256 before it is written.');
    } catch (e) {
      state.manifest = null;
      state.manifestError = messageOf(e);
      log('warn', 'Firmware list not available: ' + state.manifestError);
      setStatus('manifest-status', 'The firmware list could not be loaded. You can still install a file from this computer.', 'bad');
    }
  }

  function variantOrder(entry) {
    return { standard: 0, smith: 1, RevD: 0, RevC: 1 }[entry.variant] || 0;
  }

  function entriesFor(unit) {
    if (!state.manifest) return [];
    var revision = unit === 'FV2' && $('rev-FV2') ? $('rev-FV2').value : '';
    var builds = state.manifest.builds.filter(function (entry) {
      if (entry.model !== unit) return false;
      if (unit === 'FV2' && entry.variant !== revision) return false;
      if (!state.shows[unit] && entry.channel === 'test') return false;
      return true;
    });
    builds.sort(function (a, b) {
      var ca = a.channel === 'test' ? 1 : 0;
      var cb = b.channel === 'test' ? 1 : 0;
      if (ca !== cb) return ca - cb;
      var da = Date.parse(a.published || '') || 0;
      var db = Date.parse(b.published || '') || 0;
      if (da !== db) return db - da;
      var va = variantOrder(a);
      var vb = variantOrder(b);
      if (va !== vb) return va - vb;
      return String(a.version || a.tag || '').localeCompare(String(b.version || b.tag || ''));
    });
    return builds;
  }

  function selectedEntry(unit) {
    var select = $('build-' + unit);
    if (!select || !select.value) return null;
    var found = null;
    entriesFor(unit).forEach(function (entry) {
      if ((entry.id || entry.file) === select.value) found = entry;
    });
    return found;
  }

  function variantLabel(entry) {
    if (entry.model === 'H' && entry.variant === 'smith') return 'Smith chart';
    if (entry.model === 'H' && entry.variant === 'standard') return 'standard';
    if (entry.model === 'FV2') return entry.variant === 'RevC' ? 'Rev.C' : 'Rev.D';
    return '';
  }

  function entryLabel(entry) {
    var label = entry.label || entry.version || entry.tag || entry.file;
    var variant = variantLabel(entry);
    if (variant) label += ' (' + variant + ')';
    if (entry.channel === 'test') label += ' · test';
    var date = dateOnly(entry.published);
    if (date) label += ' · ' + date;
    return label;
  }

  function addLine(parent, label, value, className) {
    var line = make('div', className || '');
    if (label) line.appendChild(make('span', '', label + ' '));
    line.appendChild(make('span', label === 'SHA-256:' ? 'hash' : '', value));
    parent.appendChild(line);
    return line;
  }

  function renderBuilds() {
    ['H4', 'H', 'FV2', 'FV3'].forEach(function (unit) {
      var select = $('build-' + unit);
      if (!select) return;
      var previous = select.value;
      var builds = entriesFor(unit);
      clear(select);
      var placeholder = make('option', '', builds.length ? 'Choose a build' : 'No build in the firmware list');
      placeholder.value = '';
      placeholder.disabled = !builds.length;
      select.appendChild(placeholder);
      builds.forEach(function (entry) {
        var option = make('option', '', entryLabel(entry));
        option.value = entry.id || entry.file;
        select.appendChild(option);
      });
      if (previous && builds.some(function (entry) { return (entry.id || entry.file) === previous; })) {
        select.value = previous;
      } else if (builds.length) {
        select.value = builds[0].id || builds[0].file;
      } else {
        select.value = '';
      }
      updateFileCard(unit);
    });
    updateTopButtons();
  }

  function updateTopButtons() {
    ['H4', 'H', 'FV2', 'FV3'].forEach(function (unit) {
      var entry = selectedEntry(unit);
      var install = $('install-' + unit);
      var download = $('download-' + unit);
      if (install) install.disabled = state.busy || !navigator.usb || !entry;
      if (download) download.disabled = state.busy || !entry;
    });
  }

  function clearSelection() {
    state.selection = null;
    state.done = false;
    updateFileCard(state.unit);
    updateFlow();
  }

  function selectionFor(unit) {
    return state.selection && state.selection.unit === unit ? state.selection : null;
  }

  function connectedMismatch() {
    return !!(state.connected && state.detected && state.detected.model && state.detected.model !== state.unit);
  }

  function updateFileCard(unit) {
    var card = $('file-' + unit);
    if (!card) return;
    clear(card);
    var selection = selectionFor(unit);
    if (selection) {
      renderSelectionCard(card, selection);
      return;
    }
    if (state.manifestError) {
      card.appendChild(make('strong', '', 'Firmware list not available'));
      card.appendChild(make('div', '', state.manifestError));
      card.appendChild(make('div', 'small', 'Use "Install a file from this computer" below, or see webflasher/README.md.'));
      return;
    }
    var entry = selectedEntry(unit);
    if (!entry) {
      card.appendChild(make('strong', '', 'No build selected'));
      card.appendChild(make('div', 'small', state.manifest ? 'Pick a build above, or use a file from this computer.' : 'Loading the firmware list...'));
      return;
    }
    card.appendChild(make('strong', '', (entry.label || entry.version || entry.tag) + (variantLabel(entry) ? ' (' + variantLabel(entry) + ')' : '')));
    addLine(card, 'File:', entry.file);
    addLine(card, 'For:', MODELS[unit] ? MODELS[unit].label : unit);
    addLine(card, 'Size:', entry.size + ' bytes (' + DF.formatBytes(entry.size) + ')');
    addLine(card, 'SHA-256:', entry.sha256);
    if (entry.published) addLine(card, 'Released:', dateOnly(entry.published));
    if (entry.channel === 'test') {
      card.appendChild(make('div', 'warn', 'Test build: changes in it are still being tried on real units.'));
    }
    if (unit === 'FV2' || unit === 'FV3') {
      card.appendChild(make('div', 'small', 'This is saved as update.bin. It is not written over USB.'));
    } else {
      card.appendChild(make('div', 'small', 'The file is fetched and checked against this SHA-256 when you click Install.'));
    }
    var url = safeUrl(entry.release_url);
    if (url) {
      var p = make('p', 'small');
      var link = make('a', '', 'Release notes');
      link.href = url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      p.appendChild(link);
      p.appendChild(document.createTextNode(' · file: ' + entry.file));
      card.appendChild(p);
    }
  }

  function renderSelectionCard(card, selection) {
    card.appendChild(make('strong', '', (selection.mode === 'restore' ? 'Restore: ' : '') + selection.name));
    addLine(card, 'For:', MODELS[selection.unit].label);
    addLine(card, 'Mode:', selection.mode === 'restore' ? 'full backup restore' : 'install');
    addLine(card, 'Size:', selection.bytes.length + ' bytes (' + DF.formatBytes(selection.bytes.length) + ')');
    addLine(card, 'SHA-256:', selection.hash);
    if (selection.entry) {
      addLine(card, 'Release:', selection.entry.tag || selection.entry.version || '');
    } else {
      addLine(card, 'Source:', 'a file from this computer');
    }
    if (selection.plan.checks && selection.plan.checks.length) {
      var list = make('ul');
      selection.plan.checks.forEach(function (check) {
        list.appendChild(make('li', '', check));
      });
      card.appendChild(list);
    }
    if (selection.plan.warnings && selection.plan.warnings.length) {
      selection.plan.warnings.forEach(function (warning) {
        card.appendChild(make('div', 'warn', warning));
      });
    }
    var clearButton = make('button', 'secondary', 'Use the build list instead');
    clearButton.type = 'button';
    clearButton.addEventListener('click', clearSelection);
    card.appendChild(clearButton);
  }

  async function fetchEntryBytes(entry, onProgress) {
    var url = 'firmware/' + encodeURIComponent(entry.file);
    var response = await fetch(url, { cache: 'no-store' });
    if (!response.ok) throw new Error('HTTP ' + response.status + ' for ' + entry.file);
    var total = Number(response.headers.get('Content-Length')) || entry.size || 0;
    if (!response.body || typeof response.body.getReader !== 'function') {
      var whole = new Uint8Array(await response.arrayBuffer());
      if (onProgress) onProgress(whole.length, whole.length || total);
      return whole;
    }
    var reader = response.body.getReader();
    var chunks = [];
    var done = 0;
    for (;;) {
      var step = await reader.read();
      if (step.done) break;
      chunks.push(step.value);
      done += step.value.length;
      if (onProgress) onProgress(done, total || done);
    }
    var out = new Uint8Array(done);
    var at = 0;
    chunks.forEach(function (chunk) {
      out.set(chunk, at);
      at += chunk.length;
    });
    return out;
  }

  async function makeSelection(bytes, name, unit, mode, entry) {
    if (!bytes || !bytes.length) throw new Error('The file is empty.');
    if (/\.hex$/i.test(name)) {
      throw new Error('The .hex file is for STM32CubeProgrammer. Use the .dfu in the browser, or the .bin for the 2.8" H.');
    }
    var format = DF.detectFormat(bytes);
    var elements;
    if (format === 'dfuse') {
      var parsed = DF.parseDfuSe(bytes);
      if (parsed.targets.length !== 1) throw new Error('This .dfu has more than one image. Use the release file.');
      if (parsed.targets[0].alternateSetting !== 0) throw new Error('This .dfu is not for the unit\'s internal flash.');
      elements = parsed.targets[0].elements;
    } else {
      elements = DF.elementsFromBin(bytes);
    }
    var plan = DF.planFor(unit, elements, { mode: mode, format: format });
    var hash = await DF.sha256Hex(bytes);
    if (entry) {
      if (entry.size && bytes.length !== entry.size) {
        throw new Error('The downloaded file is ' + bytes.length + ' bytes, but the firmware list says ' +
          entry.size + '. Download it again.');
      }
      if (entry.sha256 && hash !== String(entry.sha256).toLowerCase()) {
        throw new Error('The downloaded file failed its SHA-256 check. Download it again.');
      }
    }
    return {
      unit: unit,
      mode: mode,
      bytes: bytes,
      name: name,
      format: format,
      elements: elements,
      plan: plan,
      hash: hash,
      entry: entry || null,
      source: entry ? 'release' : 'local'
    };
  }

  function applySelection(selection) {
    state.selection = selection;
    state.done = false;
    switchUnit(selection.unit, true);
    updateFileCard(selection.unit);
    updateFlow();
    log('info', 'Selected ' + selection.name + ' (' + selection.bytes.length + ' bytes, sha256 ' + selection.hash + ').');
    (selection.plan.checks || []).forEach(function (check) { log('info', 'Check: ' + check); });
    (selection.plan.warnings || []).forEach(function (warning) { log('warn', warning); });
    var flow = $('install-flow');
    if (flow && flow.scrollIntoView) flow.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  async function chooseManifest(unit) {
    if (state.busy) return;
    clearError();
    var entry = selectedEntry(unit);
    if (!entry) return showError('No build is selected. Choose a build, or use a file from this computer.');
    if (!navigator.usb) return showError('This browser cannot flash over USB. Use Chrome or Edge on a computer.');
    switchUnit(unit);
    state.selection = null;
    state.done = false;
    updateFileCard(unit);
    updateFlow();
    setBusy(true);
    resetProgress();
    try {
      log('info', 'Fetching ' + entry.file + '...');
      var bytes = await fetchEntryBytes(entry, function (done, total) {
        setProgress('download', done, total || entry.size);
      });
      var selection = await makeSelection(bytes, entry.file, unit, 'install', entry);
      applySelection(selection);
      progressDone('Ready. Put the unit in update mode and connect.');
    } catch (e) {
      showError(messageOf(e));
    } finally {
      setBusy(false);
      updateTopButtons();
    }
  }

  async function onLocalFile(unit, mode, input) {
    var file = input.files && input.files[0];
    if (!file) return;
    clearError();
    setBusy(true);
    try {
      var bytes = await readBytes(file);
      var target = unit;
      if (mode === 'restore') {
        if (bytes.length === 0x40000) target = 'H4';
        else if (bytes.length === 0x20000) target = 'H';
        else {
          throw new Error('A backup is exactly 262,144 bytes (H4) or 131,072 bytes (H). This file is ' +
            bytes.length + ' bytes.');
        }
      }
      var selection = await makeSelection(bytes, file.name, target, mode, null);
      applySelection(selection);
      resetProgress();
    } catch (e) {
      showError(messageOf(e));
    } finally {
      setBusy(false);
      updateTopButtons();
      input.value = '';
    }
  }

  function setBusy(busy) {
    state.busy = busy;
    document.body.classList.toggle('busy', busy);
    updateFlow();
  }

  function setStep(id, value) {
    var node = $(id);
    if (!node) return;
    if (value) node.setAttribute('data-state', value);
    else node.removeAttribute('data-state');
  }

  function switchUnit(unit, keepSelection) {
    state.unit = unit;
    var tabs = document.querySelectorAll('[data-unit]');
    for (var i = 0; i < tabs.length; i++) {
      tabs[i].setAttribute('aria-selected', tabs[i].getAttribute('data-unit') === unit ? 'true' : 'false');
    }
    ['H4', 'H', 'FV2', 'FV3'].forEach(function (name) {
      var panel = $('panel-' + name);
      if (panel) panel.hidden = name !== unit;
    });
    var flow = $('install-flow');
    if (flow) flow.hidden = (unit === 'FV2' || unit === 'FV3');
    var label = $('flow-unit');
    if (label) label.textContent = MODELS[unit] ? MODELS[unit].label : 'the unit';
    if (!keepSelection) {
      state.done = false;
    }
    updateFlow();
    updateFileCard(unit);
    updateTopButtons();
    if (typeof renderDeviceStatus === 'function') renderDeviceStatus();
  }

  function updateFlow() {
    var selection = selectionFor(state.unit);
    var flowVisible = state.unit === 'H4' || state.unit === 'H';
    var connect = $('connect');
    var backup = $('backup');
    var backupSaved = $('backup-saved');
    var install = $('install');
    var stop = $('stop');

    if (connect) {
      connect.disabled = state.busy || !navigator.usb;
      connect.textContent = state.connected ? 'Connect another unit' : 'Connect to the unit';
    }
    var paired = $('connect-paired');
    if (paired) paired.disabled = state.busy || !navigator.usb;
    if (backup) backup.disabled = state.busy || !state.connected || !state.engine || connectedMismatch();
    if (backupSaved) backupSaved.disabled = state.busy || !state.backup;
    if (install) {
      install.disabled = state.busy || !selection || !state.connected || !state.backupSaved ||
        !state.engine || connectedMismatch();
      install.textContent = selection && selection.mode === 'restore' ? 'Restore this backup' : 'Install';
    }
    if (stop) stop.disabled = !state.busy || !state.engine;

    updateTopButtons();

    if (flowVisible) {
      setStep('step-update', state.connected ? 'done' : 'active');
      setStep('step-connect', state.connected ? 'done' : 'active');
      setStep('step-backup', state.backupSaved ? 'done' : (state.connected ? 'active' : ''));
      setStep('step-install', state.done ? 'done' : ((selection && state.backupSaved && state.connected) ? 'active' : ''));
      setStep('step-done', state.done ? 'active' : '');
    }

    var note = $('flow-note');
    if (note) {
      if (connectedMismatch()) {
        note.textContent = 'The connected unit is a ' + MODELS[state.detected.model].label +
          '. Choose that unit above to back it up or install on it.';
      } else if (state.detected && selection && state.detected.model && state.detected.model !== selection.unit) {
        note.textContent = 'The connected unit is a ' + MODELS[state.detected.model].label +
          ', but the chosen file is for ' + MODELS[selection.unit].label + '. Choose that unit above.';
      } else if (selection) {
        var next;
        if (!state.connected) next = 'Put the unit in update mode and connect.';
        else if (!state.backupSaved) next = 'Save a backup next.';
        else if (state.done) next = 'Done.';
        else next = 'Click Install.';
        note.textContent = 'Ready: ' + selection.name + ' (' + DF.formatBytes(selection.bytes.length) +
          ', SHA-256 ' + shortHash(selection.hash) + '). ' + next;
      } else {
        note.textContent = 'Choose a build above, then connect the unit in update mode.';
      }
    }
  }

  function renderDeviceStatus() {
    if (!state.connected) {
      setStatus('device-status', 'Not connected.');
      return;
    }
    var info = state.transport ? state.transport.info : null;
    var model = state.detected ? state.detected.model : null;
    var parts = [];
    parts.push('Connected: ' + (info && info.productName ? info.productName : 'STM32 bootloader'));
    if (model) parts.push('this is a ' + MODELS[model].label);
    else parts.push('the model could not be read');
    if (info && info.memoryName) parts.push('layout ' + info.memoryName);
    if (info && info.transferSize) parts.push(info.transferSize + '-byte blocks');
    var kind = 'ok';
    if ((state.selection && model && model !== state.selection.unit) ||
        (model && model !== state.unit)) kind = 'bad';
    setStatus('device-status', parts.join(' · ') + '.', kind);
  }

  async function disconnectTransport() {
    if (state.transport) {
      try { await state.transport.close(); } catch (e) { /* The unit may already be gone. */ }
    }
    state.transport = null;
    state.engine = null;
    state.device = null;
    state.detected = null;
    state.connected = false;
    renderDeviceStatus();
    updateFlow();
  }

  async function openSelectedDevice(device) {
    if (state.busy) return;
    clearError();
    if (state.transport) await disconnectTransport();
    setBusy(true);
    resetProgress();
    try {
      log('info', 'Opening ' + (device.productName || 'the unit') + ' (' +
        hex4(device.vendorId) + ':' + hex4(device.productId) + '); the USB steps follow.');
      var transport = await D.openDevice(device, {
        log: function (level, message) { log(level, message); }
      });
      var engine = new D.DfuEngine(transport, {
        log: function (level, message) { log(level, message); },
        onProgress: function (p) { setProgress(p.phase, p.done, p.total); }
      });
      var detected = engine.identify();
      if (!detected) {
        var ok = await askConfirm('Which unit is this?', [
          'The browser could not read the unit\'s flash layout, so it cannot tell which NanoVNA it is.',
          'It is an STM32 update-mode device, but not one this flasher recognises.',
          'Only carry on if you are sure this is the ' + MODELS[state.unit].label + ' you chose.'
        ], 'Yes, it is', true);
        if (!ok) {
          await transport.close();
          setStatus('device-status', 'Not connected.');
          return;
        }
        detected = { model: state.unit, memoryName: transport.info.memoryName || '', confirmed: true };
      }
      if (detected.model !== state.unit) {
        await transport.close();
        throw new Error('This is a ' + MODELS[detected.model].label + ', but you chose the ' +
          MODELS[state.unit].label + '. Nothing was changed. Choose the right unit above and connect again.');
      }
      state.device = device;
      state.transport = transport;
      state.engine = engine;
      state.detected = detected;
      state.connected = true;
      state.backup = null;
      state.backupSaved = false;
      state.done = false;
      var saved = $('backup-saved');
      if (saved) saved.checked = false;
      setStatus('backup-status', 'No backup yet.');
      log('info', 'Connected: ' + (transport.info.productName || 'STM32 bootloader') +
        (transport.info.memoryName ? ' — ' + transport.info.memoryName : '') +
        ', ' + transport.info.transferSize + '-byte blocks.');
      renderDeviceStatus();
      updateFlow();
    } catch (e) {
      var message = describeUsbError(e);
      log('error', 'Could not connect: ' + message);
      showError(message);
      setStatus('device-status', 'Not connected. The log shows the USB step that failed.', 'bad');
    } finally {
      setBusy(false);
      updateTopButtons();
    }
  }

  async function connectDevice() {
    if (!navigator.usb) return showError('This browser cannot use USB. Use Chrome or Edge on a computer.');
    if (state.busy) return;
    clearError();
    try {
      var device = await navigator.usb.requestDevice({ filters: [D.USB_FILTER] });
      log('info', 'The browser returned the selected unit.');
      await openSelectedDevice(device);
    } catch (e) {
      var message = describeUsbError(e);
      log('error', 'Could not use the selected unit: ' + message);
      showError(message);
      setStatus('device-status', 'Not connected.', 'bad');
    }
  }

  async function connectPaired() {
    if (!navigator.usb) return showError('This browser cannot use USB. Use Chrome or Edge on a computer.');
    if (state.busy) return;
    clearError();
    try {
      var devices = await navigator.usb.getDevices();
      log('info', 'The browser remembers ' + devices.length + ' USB device(s) for this page.');
      var matching = devices.filter(function (d) {
        return d.vendorId === D.USB_FILTER.vendorId && d.productId === D.USB_FILTER.productId;
      });
      if (!matching.length) {
        return showError('This browser has not been allowed to use a unit in update mode yet. Click Connect and pick it from the list once.');
      }
      matching.forEach(function (d) {
        log('info', 'Remembered: ' + (d.productName || 'USB device') + ' (' +
          hex4(d.vendorId) + ':' + hex4(d.productId) + ').');
      });
      await openSelectedDevice(matching[0]);
    } catch (e) {
      var message = describeUsbError(e);
      log('error', 'Could not use a remembered unit: ' + message);
      showError(message);
    }
  }

  async function startBackup() {
    if (state.busy) return;
    if (!state.connected || !state.engine) return showError('Connect the unit first. The backup is read from the unit itself.');
    if (connectedMismatch()) {
      return showError('The connected unit is a ' + MODELS[state.detected.model].label +
        '. Choose that unit above first, so the backup has the right size.');
    }
    clearError();
    state.engine.cancelled = false;
    state.done = false;
    var unit = state.unit;
    var model = MODELS[unit];
    var name = unit.toLowerCase() + '-backup-' + timestamp() + '.bin';
    var choice;
    try {
      choice = await chooseSaveHandle(name, '.bin');
    } catch (e) {
      showError(messageOf(e));
      return;
    }
    if (choice.cancelled) {
      log('info', 'Backup cancelled. Nothing was changed on the unit.');
      return;
    }

    state.backup = null;
    state.backupSaved = false;
    var checkbox = $('backup-saved');
    if (checkbox) checkbox.checked = false;
    setBusy(true);
    resetProgress();
    setStatus('backup-status', 'Reading the unit...', 'busy');
    try {
      log('info', 'Reading ' + DF.formatBytes(model.backupSize) + ' from the unit as a backup...');
      var bytes = await state.engine.backup(FLASH_START, model.backupSize, function (done, total) {
        setProgress('backup', done, total);
      });
      if (bytes.length !== model.backupSize) {
        throw new Error('The backup came back as ' + bytes.length + ' bytes, not ' + model.backupSize +
          '. Nothing has been changed on the unit; try again.');
      }
      var hash = await DF.sha256Hex(bytes);
      state.backup = { bytes: bytes, hash: hash, name: name, unit: unit, size: bytes.length };

      if (choice.handle) {
        setProgress('save', 0, 1);
        log('info', 'Saving the backup and reading it back to check it...');
        var savedFile = await writeHandle(choice.handle, bytes, true);
        if (savedFile && savedFile.name) state.backup.name = savedFile.name;
        state.backupSaved = true;
        if (checkbox) checkbox.checked = true;
        setStatus('backup-status', 'Backup saved and read back: ' + state.backup.name + ' (' +
          DF.formatBytes(bytes.length) + ', SHA-256 ' + shortHash(hash) + ').', 'ok');
        log('info', 'Backup saved and checked: ' + state.backup.name + ' (sha256 ' + hash + ').');
      } else {
        downloadBlob(name, bytes);
        state.backupSaved = false;
        setStatus('backup-status', 'A download of ' + name + ' was started (' + DF.formatBytes(bytes.length) +
          ', SHA-256 ' + shortHash(hash) + '). Keep it, then tick the box below.', 'busy');
        log('info', 'Backup download started: ' + name + ' (sha256 ' + hash + ').');
      }
      progressDone('Backup finished.');
      updateFlow();
    } catch (e) {
      state.backup = null;
      state.backupSaved = false;
      setStatus('backup-status', 'No backup was saved. Nothing has been installed.', 'bad');
      showError(messageOf(e));
    } finally {
      setBusy(false);
      updateFlow();
    }
  }

  async function startInstall() {
    if (state.busy) return;
    clearError();
    var selection = state.selection;
    if (!selection) return showError('Choose a build, or a file from this computer, first.');
    if (selection.unit !== state.unit) {
      return showError('The chosen file is for ' + MODELS[selection.unit].label + '. Choose that unit above.');
    }
    if (!state.connected || !state.engine) return showError('Connect the unit in update mode first.');
    if (state.detected && state.detected.model && state.detected.model !== selection.unit) {
      return showError('The connected unit is a ' + MODELS[state.detected.model].label + ', but the file is for a ' +
        MODELS[selection.unit].label + '. Nothing was changed.');
    }
    if (!state.backup || !state.backupSaved) {
      return showError('Save a backup first, and keep it. Nothing is written until you do.');
    }
    if (state.backup.unit !== selection.unit) {
      return showError('The backup is for ' + MODELS[state.backup.unit].label + '. Connect that unit, or make a new backup.');
    }

    var model = MODELS[selection.unit];
    var title = selection.mode === 'restore'
      ? 'Write this backup back?'
      : 'Install ' + (selection.entry ? (selection.entry.label || selection.entry.version || selection.entry.tag) : selection.name) +
        ' on the ' + model.label + '?';
    var paragraphs = [
      'File: ' + selection.name + ' (' + DF.formatBytes(selection.bytes.length) +
        ', SHA-256 ' + shortHash(selection.hash) + ').'
    ];
    if (selection.mode === 'install') {
      if (selection.unit === 'H4') {
        paragraphs.push('It writes both parts of DipStick. The stock calibration slot (0x08023800 to 0x08028000) is not erased.');
      }
      paragraphs.push('It erases ' + selection.plan.pages.length + ' flash pages, writes ' +
        DF.formatBytes(selection.plan.totalBytes) + ', then reads every byte back and compares it.');
    } else {
      paragraphs.push('This writes every flash page, including settings and calibrations, and replaces them with the backup.');
    }
    paragraphs.push('Your current state is in ' + state.backup.name + ' (SHA-256 ' + shortHash(state.backup.hash) + ').');
    paragraphs.push('Do not unplug the unit until the page says Done.');
    var ok = await askConfirm(title, paragraphs, selection.mode === 'restore' ? 'Restore' : 'Install',
      selection.mode === 'restore');
    if (!ok) return;

    state.engine.cancelled = false;
    setBusy(true);
    resetProgress();
    var extraReads = [];
    if (selection.unit === 'H4' && selection.mode === 'install') {
      extraReads.push({
        address: model.stockSlot.start,
        length: model.stockSlot.end - model.stockSlot.start,
        label: 'the stock calibration slot'
      });
    }
    var warning = '';
    var stockNote = '';
    try {
      log('info', 'Starting ' + (selection.mode === 'restore' ? 'restore' : 'install') + ': ' +
        selection.name + ' (sha256 ' + selection.hash + ').');
      var result = await state.engine.flash(selection.plan, { extraReads: extraReads });
      log('info', 'Wrote and checked ' + DF.formatBytes(result.checked) + '.');
      if (extraReads.length) {
        var slot = model.stockSlot;
        var at = slot.start - FLASH_START;
        var expected = state.backup.bytes.subarray(at, at + (slot.end - slot.start));
        var actual = result.extraReads[0] ? result.extraReads[0].data : null;
        if (!actual) {
          stockNote = 'The stock calibration slot could not be read back, so that check was skipped. The install itself verified.';
          log('warn', stockNote);
        } else if (D.bytesEqual(actual, expected)) {
          log('info', 'The stock calibration slot is unchanged.');
        } else {
          warning = 'The stock calibration area changed during the install. This should never happen. Keep the backup ' +
            state.backup.name + ' and report it.';
          log('error', warning);
        }
      }
      var restarted = await state.engine.detach();
      log('info', restarted ? 'The unit was asked to restart.' :
        'The restart request did not go through; switch the unit off and on.');
      progressDone('Done.');
      state.done = true;
      var doneText = selection.mode === 'restore'
        ? 'The backup has been written back. The unit restarts by itself.'
        : 'DipStick is installed. The unit restarts by itself.';
      if (!restarted) doneText += ' It did not restart by itself; unplug it, switch it off and on.';
      if (stockNote) doneText += ' ' + stockNote;
      if (warning) doneText += ' ' + warning;
      var doneNode = $('done-text');
      if (doneNode) doneNode.textContent = doneText;
      await disconnectTransport();
      if (warning) showError(warning);
      var doneStep = $('step-done');
      if (doneStep && doneStep.scrollIntoView) doneStep.scrollIntoView({ behavior: 'smooth', block: 'center' });
    } catch (e) {
      var message = messageOf(e);
      if (e && e.code === 'cancelled') {
        setStatus('progress-text', 'Stopped. The unit is still in update mode; install again when you are ready.', 'busy');
        log('warn', message);
      } else {
        showError(message + ' No further writes were made; put the unit back in update mode and install again.');
      }
    } finally {
      setBusy(false);
      updateFlow();
    }
  }

  function stopInstall() {
    if (!state.busy || !state.engine) return;
    state.engine.cancelled = true;
    log('warn', 'Stopping after the current block. The unit stays in update mode.');
    setStatus('progress-text', 'Stopping after the current block...', 'busy');
    var stop = $('stop');
    if (stop) stop.disabled = true;
  }

  async function verifyEntryBytes(entry, bytes) {
    if (entry.size && bytes.length !== entry.size) {
      throw new Error('The downloaded file is ' + bytes.length + ' bytes, but the firmware list says ' +
        entry.size + '. Download it again.');
    }
    var hash = await DF.sha256Hex(bytes);
    if (entry.sha256 && hash !== String(entry.sha256).toLowerCase()) {
      throw new Error('The downloaded file failed its SHA-256 check. Download it again.');
    }
    return hash;
  }

  function showSaveNote(unit, text, kind) {
    var panel = $('panel-' + unit);
    if (!panel) return;
    var note = $('save-note-' + unit);
    if (!note) {
      note = make('p');
      note.id = 'save-note-' + unit;
      panel.appendChild(note);
    }
    note.className = 'status ' + (kind || 'ok');
    note.textContent = text;
  }

  async function downloadUpdate(unit) {
    if (state.busy) return;
    clearError();
    var entry = selectedEntry(unit);
    if (!entry) return showError('No build is selected.');
    var choice;
    try {
      choice = await chooseSaveHandle('update.bin', '.bin');
    } catch (e) {
      showError(messageOf(e));
      return;
    }
    if (choice.cancelled) return;

    setBusy(true);
    resetProgress();
    try {
      log('info', 'Fetching ' + entry.file + ' for the update drive...');
      var bytes = await fetchEntryBytes(entry, function (done, total) {
        setProgress('download', done, total || entry.size);
      });
      var hash = await verifyEntryBytes(entry, bytes);
      if (choice.handle) {
        await writeHandle(choice.handle, bytes, true);
        showSaveNote(unit, 'Saved update.bin (' + DF.formatBytes(bytes.length) + ', SHA-256 ' +
          shortHash(hash) + '). Copy it to the update drive as described above.', 'ok');
        log('info', 'Saved update.bin from ' + entry.file + ' (sha256 ' + hash + ').');
      } else {
        downloadBlob('update.bin', bytes);
        showSaveNote(unit, 'A download of update.bin was started (' + DF.formatBytes(bytes.length) +
          ', SHA-256 ' + shortHash(hash) + '). Copy it to the update drive as described above.', 'busy');
        log('info', 'update.bin download started from ' + entry.file + ' (sha256 ' + hash + ').');
      }
      progressDone('Saved update.bin.');
    } catch (e) {
      showError(messageOf(e));
    } finally {
      setBusy(false);
      updateTopButtons();
    }
  }

  async function saveLocalUpdate(unit, input) {
    var file = input.files && input.files[0];
    if (!file) return;
    clearError();
    setBusy(true);
    try {
      var bytes = await readBytes(file);
      var hash = await DF.sha256Hex(bytes);
      downloadBlob('update.bin', bytes);
      showSaveNote(unit, 'A download of update.bin was started (' + DF.formatBytes(bytes.length) +
        ', SHA-256 ' + shortHash(hash) + '). Copy it to the update drive as described above.', 'busy');
      log('info', 'Saved update.bin from ' + file.name + ' (sha256 ' + hash + ').');
    } catch (e) {
      showError(messageOf(e));
    } finally {
      setBusy(false);
      updateTopButtons();
      input.value = '';
    }
  }

  function wire() {
    var tabs = document.querySelectorAll('[data-unit]');
    for (var i = 0; i < tabs.length; i++) {
      (function (button) {
        button.addEventListener('click', function () {
          switchUnit(button.getAttribute('data-unit'));
        });
      })(tabs[i]);
    }

    ['H4', 'H', 'FV2', 'FV3'].forEach(function (unit) {
      var select = $('build-' + unit);
      if (select) {
        select.addEventListener('change', function () {
          if (state.selection && state.selection.unit === unit) state.selection = null;
          state.done = false;
          updateFileCard(unit);
          updateFlow();
        });
      }
      var show = $('show-tests-' + unit);
      if (show) {
        show.addEventListener('change', function () {
          state.shows[unit] = show.checked;
          if (state.selection && state.selection.unit === unit && state.selection.entry) state.selection = null;
          renderBuilds();
          updateFlow();
        });
      }
    });

    var revision = $('rev-FV2');
    if (revision) {
      revision.addEventListener('change', function () {
        if (state.selection && state.selection.unit === 'FV2') state.selection = null;
        renderBuilds();
        updateFlow();
      });
    }

    var installH4 = $('install-H4');
    if (installH4) installH4.addEventListener('click', function () { chooseManifest('H4'); });
    var installH = $('install-H');
    if (installH) installH.addEventListener('click', function () { chooseManifest('H'); });
    var downloadFV2 = $('download-FV2');
    if (downloadFV2) downloadFV2.addEventListener('click', function () { downloadUpdate('FV2'); });
    var downloadFV3 = $('download-FV3');
    if (downloadFV3) downloadFV3.addEventListener('click', function () { downloadUpdate('FV3'); });

    bindFile('file-H4-input', function (input) { onLocalFile('H4', 'install', input); });
    bindFile('restore-H4-input', function (input) { onLocalFile('H4', 'restore', input); });
    bindFile('file-H-input', function (input) { onLocalFile('H', 'install', input); });
    bindFile('restore-H-input', function (input) { onLocalFile('H', 'restore', input); });
    bindFile('file-FV2-input', function (input) { saveLocalUpdate('FV2', input); });
    bindFile('file-FV3-input', function (input) { saveLocalUpdate('FV3', input); });

    var connect = $('connect');
    if (connect) connect.addEventListener('click', connectDevice);
    var paired = $('connect-paired');
    if (paired) paired.addEventListener('click', connectPaired);
    var backup = $('backup');
    if (backup) backup.addEventListener('click', startBackup);
    var install = $('install');
    if (install) install.addEventListener('click', startInstall);
    var stop = $('stop');
    if (stop) stop.addEventListener('click', stopInstall);

    var saved = $('backup-saved');
    if (saved) {
      saved.addEventListener('change', function () {
        state.backupSaved = saved.checked && !!state.backup;
        updateFlow();
      });
    }

    var copy = $('copy-log');
    if (copy) copy.addEventListener('click', copyLog);
    var clearLogButton = $('clear-log');
    if (clearLogButton) {
      clearLogButton.addEventListener('click', function () {
        state.log = [];
        var pre = $('log');
        if (pre) pre.textContent = '';
      });
    }

    if (navigator.usb) {
      navigator.usb.addEventListener('disconnect', onDisconnect);
      navigator.usb.addEventListener('connect', function () {
        log('info', 'A USB device was plugged in. If it is the unit in update mode, click Connect.');
      });
    }
    window.addEventListener('beforeunload', function (event) {
      if (state.busy) {
        event.preventDefault();
        event.returnValue = '';
      }
    });
    window.addEventListener('error', function (event) {
      log('error', 'Unexpected page error: ' + (event.message || 'unknown'));
    });
    window.addEventListener('unhandledrejection', function (event) {
      log('error', 'Unexpected failure: ' + messageOf(event.reason));
    });
  }

  function bindFile(id, handler) {
    var input = $(id);
    if (!input) return;
    input.addEventListener('change', function () { handler(input); });
  }

  function onDisconnect(event) {
    if (!state.device || event.device !== state.device) return;
    var wasBusy = state.busy;
    state.transport = null;
    state.engine = null;
    state.device = null;
    state.detected = null;
    state.connected = false;
    log('warn', 'The unit was unplugged.');
    renderDeviceStatus();
    updateFlow();
    if (wasBusy) {
      showError('The unit was unplugged while it was being used. It is not damaged; put it back in update mode and start again. A backup that finished is still saved.');
    }
  }

  async function copyLog() {
    var text = state.log.join('\n');
    if (!text) {
      showError('The log is empty.');
      return;
    }
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        log('info', 'Log copied to the clipboard.');
        return;
      }
    } catch (e) { /* Try the old way. */ }
    try {
      var area = document.createElement('textarea');
      area.value = text;
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      document.execCommand('copy');
      area.remove();
      log('info', 'Log copied to the clipboard.');
    } catch (e) {
      showError('Could not copy the log. Select its text and copy it by hand.');
    }
  }

  function init() {
    var support = $('support-banner');
    if (!navigator.usb) {
      if (support) support.hidden = false;
    }
    if (!window.isSecureContext) {
      var secure = $('secure-banner');
      if (secure) secure.hidden = false;
    }
    wire();
    switchUnit('H4');
    // The F V3 has only experimental builds so far, so its list starts open.
    state.shows.FV3 = true;
    var fv3Tests = $('show-tests-FV3');
    if (fv3Tests) fv3Tests.checked = true;
    resetProgress();
    log('info', 'DipStick web flasher starting. The firmware is written directly; nothing is uploaded anywhere.');
    log('info', 'Browser: ' + navigator.userAgent);
    loadManifest().then(function () {
      renderBuilds();
      updateFlow();
    });
    updateFlow();
  }

  init();
})();
