'use strict';

const fs = require('fs');

// Dot-folders (.git, .next, .svelte-kit, .astro, .tondavo…), deps and Xcode DerivedData (dd, dd-*) are written by
// tools, not by you; reloading on them makes the phone reload on its own compiles. dist/build are NOT ignored:
// a watch-compile setup wants the reload when the build lands.
const IGNORE_RE = /(^|[\\/])(\.[^\\/]+|node_modules|dd(-[^\\/]+)?)([\\/]|$)|(\.log|\.swp|~)$/;

function watchDirectory(rootDir, onChange, debounceMs = 150) {
  let timer = null;
  let watcher = null;
  try {
    watcher = fs.watch(rootDir, { recursive: true }, (_event, filename) => {
      if (!filename || IGNORE_RE.test(String(filename))) return;
      clearTimeout(timer);
      timer = setTimeout(() => onChange(String(filename)), debounceMs);
    });
    watcher.on('error', () => {});
  } catch (_) {}

  return () => {
    clearTimeout(timer);
    if (watcher) watcher.close();
  };
}

module.exports = { watchDirectory, IGNORE_RE };
