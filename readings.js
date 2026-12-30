// The readings kept for study (developer option): each series played with the voice, as a JSON file
// and the sound the recognizer received. They live in IndexedDB on the device, for a day or two, and
// leave it only as the zip the parent sends. Used by Browser.kt in both builds.
(function (root) {
  'use strict';
  var KEEP_DAYS = 2, MAX_BYTES = 200e6, STORE = 'files';

  // A file: { key: '<day>/<profile id>/<name>', day, profile, name, at, size, data: ArrayBuffer }.
  var opening = null;
  function db() {
    return opening = opening || new Promise(function (ok, no) {
      var r = indexedDB.open('oralto-readings', 1);
      r.onupgradeneeded = function () { r.result.createObjectStore(STORE, { keyPath: 'key' }); };
      r.onsuccess = function () { ok(r.result); };
      r.onerror = function () { opening = null; no(r.error); };
    });
  }
  function run(mode, work) {
    return db().then(function (d) {
      return new Promise(function (ok, no) {
        var tx = d.transaction(STORE, mode), out = work(tx.objectStore(STORE));
        tx.oncomplete = function () { ok(out && out.result); };
        tx.onerror = tx.onabort = function () { no(tx.error); };
      });
    });
  }
  // What is there, without loading the sounds all at once.
  function list() {
    var found = [];
    return run('readonly', function (s) {
      s.openCursor().onsuccess = function (e) {
        var c = e.target.result; if (!c) return;
        var v = c.value; found.push({ key: v.key, day: v.day, profile: v.profile, name: v.name, at: v.at, size: v.size }); c.continue();
      };
    }).then(function () { return found; });
  }
  function remove(files) { return files.length ? run('readwrite', function (s) { files.forEach(function (f) { s.delete(f.key); }); }) : Promise.resolve(); }
  // The files too old, then the oldest ones beyond the size allowed.
  function outdated(files, today) {
    var out = files.filter(function (f) { return f.day <= today - KEEP_DAYS; });
    var left = files.filter(function (f) { return f.day > today - KEEP_DAYS; }).sort(function (a, b) { return b.at - a.at; }), sum = 0;
    left.forEach(function (f) { sum += f.size; if (sum > MAX_BYTES) out.push(f); });
    return out;
  }
  function trim(today) { return list().then(function (files) { return remove(outdated(files, today)); }); }

  // One character per sample, silence at 16384: see micStart in Browser.kt.
  function wav(samples, rate) {
    var n = samples.length, b = new ArrayBuffer(44 + 2 * n), v = new DataView(b);
    var text = function (at, s) { for (var i = 0; i < s.length; i++) v.setUint8(at + i, s.charCodeAt(i)); };
    text(0, 'RIFF'); v.setUint32(4, 36 + 2 * n, true); text(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, rate, true); v.setUint32(28, 2 * rate, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); text(36, 'data'); v.setUint32(40, 2 * n, true);
    for (var i = 0; i < n; i++) v.setInt16(44 + 2 * i, (samples.charCodeAt(i) - 16384) * 2, true);
    return b;
  }

  var table = null;
  function crc(bytes) {
    if (!table) { table = new Uint32Array(256); for (var i = 0; i < 256; i++) { var c = i; for (var k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; table[i] = c >>> 0; } }
    var r = 0xFFFFFFFF;
    for (var j = 0; j < bytes.length; j++) r = table[(r ^ bytes[j]) & 255] ^ (r >>> 8);
    return (r ^ 0xFFFFFFFF) >>> 0;
  }
  // A zip without compression: sound hardly shrinks. files: [{ name, at, data }]; returns the parts of a Blob.
  function zip(files) {
    var parts = [], index = [], at = 0;
    var header = function (size, fields) { var v = new DataView(new ArrayBuffer(size)), p = 0; fields.forEach(function (f) { if (f[0] === 4) v.setUint32(p, f[1], true); else v.setUint16(p, f[1], true); p += f[0]; }); return new Uint8Array(v.buffer); };
    files.forEach(function (f) {
      var name = new TextEncoder().encode(f.name), bytes = new Uint8Array(f.data), d = new Date(f.at);
      var time = d.getHours() << 11 | d.getMinutes() << 5 | d.getSeconds() >> 1, date = (d.getFullYear() - 1980) << 9 | (d.getMonth() + 1) << 5 | d.getDate();
      // Flag 0x800: the name is UTF-8.
      var common = [[2, 20], [2, 0x800], [2, 0], [2, time], [2, date], [4, crc(bytes)], [4, bytes.length], [4, bytes.length], [2, name.length], [2, 0]];
      parts.push(header(30, [[4, 0x04034b50]].concat(common)), name, bytes);
      index.push(header(46, [[4, 0x02014b50], [2, 20]].concat(common, [[2, 0], [2, 0], [2, 0], [4, 0], [4, at]])), name);
      at += 30 + name.length + bytes.length;
    });
    var size = index.reduce(function (n, p) { return n + p.length; }, 0);
    return parts.concat(index, [header(22, [[4, 0x06054b50], [2, 0], [2, 0], [2, files.length], [2, files.length], [4, size], [4, at], [2, 0]])]);
  }

  var ready = null;
  var warn = function (e) { console.warn('readings', e && e.message || e); };
  root.oraltoReadings = {
    // text: the JSON; samples: the sound, or '' when there is none. name: without extension.
    save: function (today, profile, name, text, samples) {
      var now = Date.now(), files = [[name + '.json', new TextEncoder().encode(text).buffer]];
      if (samples) files.push([name + '.wav', wav(samples, 16000)]);
      return run('readwrite', function (s) {
        files.forEach(function (f) { s.put({ key: today + '/' + profile + '/' + f[0], day: today, profile: profile, name: f[0], at: now, size: f[1].byteLength, data: f[1] }); });
      }).then(function () { return trim(today); }).catch(warn);
    },
    trim: function (today) { return trim(today).catch(warn); },
    // Deletes the readings of a profile, or all of them ('').
    clear: function (profile, done) {
      ready = null;
      return list().then(function (l) { return remove(l.filter(function (f) { return !profile || f.profile === profile; })); }).catch(warn).then(function () { if (done) done(); });
    },
    // done(series, bytes) of a day.
    count: function (day, done) {
      return list().then(function (l) {
        l = l.filter(function (f) { return f.day === day; });
        done(l.filter(function (f) { return /\.json$/.test(f.name) && !/^voix/.test(f.name); }).length, l.reduce(function (n, f) { return n + f.size; }, 0));
      }).catch(function (e) { warn(e); done(0, 0); });
    },
    // Makes the zip of a day, sent by the next touch: a browser shares a file only right after one. done(bytes), 0 when it failed.
    prepare: function (day, title, done) {
      ready = null;
      return run('readonly', function (s) { return s.getAll(IDBKeyRange.bound(day + '/', day + '/\uffff')); }).then(function (l) {
        var blob = new Blob(zip(l), { type: 'application/zip' });
        ready = new File([blob], title + '.zip', { type: 'application/zip' });
        done(blob.size);
      }).catch(function (e) { warn(e); done(0); });
    },
    send: function () {
      if (!ready) return;
      var f = ready, download = function () {
        var a = document.createElement('a'); a.href = URL.createObjectURL(f); a.download = f.name; document.body.appendChild(a); a.click(); a.remove();
        setTimeout(function () { URL.revokeObjectURL(a.href); }, 60000);
      };
      // The share sheet on phones and tablets, where an installed app has no downloads.
      var touch = navigator.maxTouchPoints > 0;
      if (touch && navigator.canShare && navigator.canShare({ files: [f] })) navigator.share({ files: [f] }).catch(function (e) { if (e.name !== 'AbortError') download(); });
      else download();
    }
  };
  if (typeof module !== 'undefined') module.exports = { wav: wav, zip: zip, outdated: outdated };
})(typeof window !== 'undefined' ? window : globalThis);
