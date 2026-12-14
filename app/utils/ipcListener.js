"use strict";

/**
 * Runs an `ipcMain.on`/`ipcMain.once` listener and contains the two ways it can
 * fail outside Electron's own promise handling: a synchronous throw and a
 * rejected promise. Both would otherwise reach the process-wide
 * `uncaughtException`/`unhandledRejection` handlers and can take the app down
 * (#3241). Only the channel and error message are logged.
 *
 * @param {string} channel
 * @param {Function} handler
 * @param {Electron.IpcMainEvent} event
 * @param {unknown[]} args
 * @returns {unknown} the handler's return value, or undefined when it threw
 */
function runIpcListener(channel, handler, event, args) {
  try {
    const result = handler(event, ...args);
    if (result && typeof result.catch === "function") {
      result.catch((error) => {
        console.error(`[IPC] Handler for ${channel} rejected`, {
          message: error?.message ?? String(error),
        });
      });
    }
    return result;
  } catch (error) {
    console.error(`[IPC] Handler for ${channel} threw`, {
      message: error?.message ?? String(error),
    });
    return undefined;
  }
}

module.exports = { runIpcListener };
