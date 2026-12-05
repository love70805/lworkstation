// asar 3 promisifies glob.glob. rimraf 2 calls the CommonJS export and sync.
// Keep those entry points while leaving all matching to the patched library.
const modern = require('glob');
const optionsFor = options => ({ windowsPathsNoEscape: process.platform === 'win32', ...options });

function glob(pattern, options, callback) {
  if (typeof options === 'function') {
    callback = options;
    options = {};
  }
  const found = modern.glob(pattern, optionsFor(options)).then(paths => paths.sort());
  if (!callback) return found;
  found.then(paths => callback(null, paths), callback);
}

glob.glob = glob;
glob.sync = (pattern, options) => modern.globSync(pattern, optionsFor(options)).sort();
glob.hasMagic = (pattern, options) => modern.hasMagic(pattern, optionsFor(options));
module.exports = glob;
