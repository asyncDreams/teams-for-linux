const log = require("electron-log/main");
const { sanitizeLogData } = require("../utils/logSanitizer");

function mergeWith(target, source, customizer) {
  for (const key of Object.keys(source)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    const customResult = customizer(target[key], source[key], key);
    if (customResult !== undefined) {
      target[key] = customResult;
    } else if (
      source[key] && typeof source[key] === "object" && !Array.isArray(source[key]) &&
      target[key] && typeof target[key] === "object" && !Array.isArray(target[key])
    ) {
      mergeWith(target[key], source[key], customizer);
    } else {
      target[key] = source[key];
    }
  }
  return target;
}

const DEFAULT_LOG_LEVELS = [
  "error",
  "warn",
  "info",
  "verbose",
  "debug",
  "silly",
];

exports.init = function (config) {
  // electron-log defaults transports.ipc.level to "silly" when the app is not
  // packaged, so dev runs forward every main-process log to the renderer. That
  // leaks logs into DevTools and produces a disposed-RenderFrame warning loop
  // on shutdown. Reset it before applying config; only an explicit valid level
  // re-enables IPC forwarding (#3340).
  if (log.transports?.ipc) {
    log.transports.ipc.level = false;
  }

  if (config) {
    if (config === "console") {
      console.debug("Initialising logger the default console");
      return;
    } else {
      console.debug(
        `Initialising logger with config: ${JSON.stringify(config)}`,
      );
      mergeWith(log, config, (obj, src) =>
        typeof obj === "function" ? Object.assign(obj, src) : undefined,
      );
      // Only a valid, explicit level name may enable the IPC transport; values
      // such as true or a typo fail open in electron-log and forward all logs.
      const ipcTransport = log.transports?.ipc;
      if (ipcTransport) {
        const validLevels = Array.isArray(log.levels) ? log.levels : DEFAULT_LOG_LEVELS;
        if (typeof ipcTransport.level !== "string" || !validLevels.includes(ipcTransport.level)) {
          ipcTransport.level = false;
        }
      }
      log.initialize();

      // Add PII sanitization hook to all log transports
      log.hooks.push((message) => {
        message.data = sanitizeLogData(message.data);
        return message;
      });

      Object.assign(console, log.functions);
      if (log.transports?.file?.level) {
        console.debug(
          `File logging at ${log.transports.file.getFile().path} with level ${log.transports.file.level}`,
        );
      }
      if (log.transports?.console?.level) {
        console.debug(
          `Console logging enabled with level ${log.transports.console.level}`,
        );
      }
      console.debug("Logger initialised");
    }
  } else {
    console.info("Overwriting the console functions to disable the logs");
    console.log = function () {};
    console.info = function () {};
    console.debug = function () {};
    console.warn = function () {};
    console.error = function () {};
  }
};
