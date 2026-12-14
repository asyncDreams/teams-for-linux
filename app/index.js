const {
  app,
  dialog,
  ipcMain,
  globalShortcut,
  systemPreferences,
  nativeImage,
  session,
} = require("electron");
const path = require("node:path");
const crypto = require("node:crypto");
const CustomBackground = require("./customBackground");
const CustomStickers = require("./customStickers");
const { MQTTClient } = require("./mqtt");
const MQTTMediaStatusService = require("./mqtt/mediaStatusService");
const HomeAssistantDiscovery = require("./mqtt/homeAssistantDiscovery");
const GraphApiClient = require("./graphApi");
const { registerGraphApiHandlers } = require("./graphApi/ipcHandlers");
const { NextMeetingPoller } = require("./graphApi/nextMeetingPoller");
const { CalendarDeltaSync, registerCalendarPanelHandlers } = require("./graphApi/calendarDeltaSync");
const { MailPoller } = require("./graphApi/mailPoller");
const { validateIpcChannel, allowedChannels } = require("./security/ipcValidator");
const { runIpcListener } = require("./utils/ipcListener");
const { sanitize: sanitizePii } = require("./utils/logSanitizer");
const { register: registerGlobalShortcuts, sendKeyboardEventToWindow } = require("./globalShortcuts");
const CommandLineManager = require("./startup/commandLine");
const NotificationService = require("./notifications/service");
const NotificationHistoryService = require("./notifications/history");
const CustomNotificationManager = require("./notificationSystem");
const DownloadManager = require("./downloadManager");
const QuickChatManager = require("./quickChat");
const ScreenSharingService = require("./screenSharing/service");
const { LinuxMediaControls } = require("./linux/mediaControls");
const PartitionsManager = require("./partitions/manager");
const ProfilesManager = require("./profilesManager");
const ProfileViewManager = require("./mainAppWindow/profileViewManager");
const IdleMonitor = require("./idle/monitor");
const AutoUpdater = require("./autoUpdater");
const WebAuthn = require("./webauthn");
const os = require("node:os");
const isMac = os.platform() === "darwin";

const perf = require("./utils/perf");

const { NETWORK_ERROR_PATTERNS } = require("./config/defaults");

function isNetworkError(message) {
  if (typeof message !== 'string') return false;
  if (NETWORK_ERROR_PATTERNS.some(pattern => message.includes(pattern))) return true;
  // "Object has been destroyed" errors can occur when the window is destroyed
  // during network-triggered operations (e.g., reload after network recovery).
  // These are transient and should not terminate the app.
  if (message.includes('Object has been destroyed')) return true;
  // "Script failed to execute" occurs when executeJavaScript runs on a page where
  // APIs are unavailable (e.g., Chrome error pages after ERR_NAME_NOT_RESOLVED).
  // This is a symptom of network failure, not a fatal error.
  if (message.includes('Script failed to execute')) return true;
  return false;
}

// Top-level error handlers for crash diagnostics
process.on('uncaughtException', (error) => {
  const message = error instanceof Error ? error.message : String(error);
  const stack = error instanceof Error ? error.stack : undefined;
  if (isNetworkError(message)) {
    console.error('[ERROR] Network-related uncaught exception (not terminating):', { message });
    return;
  }
  console.error('[FATAL] Uncaught exception:', { message, stack });
  process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  const message = reason instanceof Error ? reason.message : String(reason);
  const stack = reason instanceof Error ? reason.stack : undefined;
  if (isNetworkError(message)) {
    console.error('[ERROR] Network-related unhandled rejection (not terminating):', { message });
    return;
  }
  console.error('[FATAL] Unhandled promise rejection:', { message, stack });
  process.exit(1);
});

// Support for E2E testing: use temporary userData directory for clean state
if (process.env.E2E_USER_DATA_DIR) {
  app.setPath("userData", process.env.E2E_USER_DATA_DIR);
}

// This must be executed before loading the config file.
perf.mark("index:enter");
CommandLineManager.addSwitchesBeforeConfigLoad();
perf.mark("index:switchesBeforeConfig");

const { AppConfiguration } = require("./appConfiguration");
const appConfig = new AppConfiguration(
  app.getPath("userData"),
  app.getVersion()
);

const config = appConfig.startupConfig;
config.appPath = path.join(__dirname, app.isPackaged ? "../../" : "");

perf.mark("index:configLoaded");
CommandLineManager.addSwitchesAfterConfigLoad(config);
perf.mark("index:switchesAfterConfig");

// ADR-020: multi-account is mutually exclusive with Intune MAM.
// The Linux D-Bus Microsoft Identity Broker has undocumented behavior
// around concurrent enrollments for different UPNs on one machine, so
// force multi-account off when Intune is enabled.
const intuneEnabled = config.auth?.intune?.enabled;
if (config.multiAccount?.enabled && intuneEnabled) {
  const warning =
    "[MultiAccount] Intune SSO is enabled (auth.intune.enabled); multi-account is not supported in this configuration and will be disabled for this session.";
  console.warn(warning);
  config.warnings = [...(config.warnings || []), warning];
  config.multiAccount.enabled = false;
}

let userStatus = -1;
let microphoneControlState = 'unknown';
let mqttClient = null;
let mqttMediaStatusService = null;
let haDiscovery = null;
let graphApiClient = null;
let nextMeetingPoller = null;
let calendarDeltaSync = null;
let mailPoller = null;
let quickChatManager = null;
let presenceDiagnostics = {
  enabled: false,
  current: null,
  pending: null,
  activeProviders: [],
  lastSyncAt: null,
  providers: [],
  lastTransitionAt: null,
};

const { createPlayer } = require("./audio/player");
const player = createPlayer();

const certificateModule = require("./certificate");
const clientCertificate = require("./clientCertificate");
const backgroundPortal = require("./backgroundPortal");
const CacheManager = require("./cacheManager");
const gotTheLock = app.requestSingleInstanceLock();
const mainAppWindow = require("./mainAppWindow");

// Injected into NotificationService to break coupling
const getUserStatus = () => userStatus;
const notificationHistoryService = new NotificationHistoryService(
  app.getPath("userData"),
  config.notifications?.history
);

const notificationService = new NotificationService(
  player,
  config,
  mainAppWindow,
  getUserStatus,
  null,
  notificationHistoryService
);

const screenSharingService = new ScreenSharingService();
const linuxMediaControls = new LinuxMediaControls(config, () => mainAppWindow.getWindow());

const partitionsManager = new PartitionsManager(appConfig.settingsStore);

// ADR-020: ProfilesManager owns persistence for the multi-account switcher.
// Constructed unconditionally so its API is available to other main-process
// modules; IPC handlers register only when `multiAccount.enabled === true`,
// keeping the renderer surface byte-identical with the flag off.
const profilesManager = new ProfilesManager(appConfig.settingsStore);

// Per-profile WebContentsView lifecycle. Only constructed when the
// multi-account flag is on; the manager is wired to the main window
// after `mainAppWindow.onAppReady` resolves.
let profileViewManager = null;
let extensionManager = null;

const idleMonitor = new IdleMonitor(config, getUserStatus);
const ExtensionManager = require("./extensions/manager");


const customNotificationManager = new CustomNotificationManager(config, mainAppWindow);

// Issue #2512: Electron silently saves downloads to ~/Downloads with no UI
// feedback unless `session.on('will-download', …)` is wired up. The manager
// itself attaches to the Teams session inside handleAppReady once the main
// window has been created (the partition is provisioned at that point).
// `mainAppWindow` is passed so the manager can drive the taskbar progress bar.
// On Linux, wire in two D-Bus emitters that complement each other:
//   - `jobViewEmitter`: per-download progress in KDE Plasma's notification
//     widget (same surface users see for Firefox / Dolphin / KIO).
//   - `launcherEntryEmitter`: aggregate progress on the dock icon for
//     GNOME/Ubuntu users running Ubuntu Dock or Dash-to-Dock (the largest
//     Linux DE audience). Bypasses Electron's `setProgressBar` Linux gate.
// Both degrade to no-op if their respective service isn't on the bus, so
// non-KDE / non-GNOME setups fall back to the window-title `[N%]` prefix.
let jobEmitter = null;
let launcherEmitter = null;
if (os.platform() === "linux") {
  try {
    jobEmitter = require("./downloadManager/jobViewEmitter");
  } catch (error) {
    console.warn("[DownloadManager] JobView emitter unavailable", {
      message: error.message,
    });
  }
  try {
    launcherEmitter = require("./downloadManager/launcherEntryEmitter");
  } catch (error) {
    console.warn("[DownloadManager] LauncherEntry emitter unavailable", {
      message: error.message,
    });
  }
}
const downloadManager = new DownloadManager(config, mainAppWindow, jobEmitter, launcherEmitter);

if (isMac) {
  requestMediaAccess();
}

const protocolClient = "msteams";
if (!app.isDefaultProtocolClient(protocolClient, process.execPath)) {
  app.setAsDefaultProtocolClient(protocolClient, process.execPath);
}

if (gotTheLock) {
  app.on("second-instance", mainAppWindow.onAppSecondInstance);
  app.once("ready", () => perf.mark("app:ready"));
  app.on("ready", handleAppReady);
  app.on("quit", () => console.debug("quit"));
  app.on("render-process-gone", onRenderProcessGone);
  app.on("will-quit", async () => {
    perf.stopMemorySampling();
    console.debug("will-quit");
    if (nextMeetingPoller) {
      nextMeetingPoller.stop();
      nextMeetingPoller = null;
    }
    if (calendarDeltaSync) {
      calendarDeltaSync.stop();
      calendarDeltaSync = null;
    }
    if (mailPoller) {
      mailPoller.stop();
      mailPoller = null;
    }
    // Pop-out meeting windows are BrowserWindows on the app's session; close
    // them explicitly so quit is never blocked by a lingering meeting.
    mainAppWindow.closeMeetingWindows();
    if (mqttClient) {
      await mqttClient.disconnect();
    }
  });

  // Flush any debounced notification-history writes so a trailing burst of
  // notifications is persisted before the process exits.
  app.on("before-quit", () => {
    notificationHistoryService.flush();
  });
  app.on("certificate-error", handleCertificateError);
  app.on("browser-window-focus", handleGlobalShortcutDisabled);
  app.on("browser-window-blur", handleGlobalShortcutDisabledRevert);

  // IPC Security: wrap handler-registration methods so every renderer-initiated
  // IPC call is validated against the allowlist in app/security/ipcValidator.js.
  const originalIpcHandle = ipcMain.handle.bind(ipcMain);
  const originalIpcOn = ipcMain.on.bind(ipcMain);
  const originalIpcOnce = ipcMain.once.bind(ipcMain);

  ipcMain.handle = (channel, handler) => {
    return originalIpcHandle(channel, (event, ...args) => {
      if (!validateIpcChannel(channel, args.length > 0 ? args[0] : null)) {
        console.error(`[IPC Security] Rejected handle request for channel: ${channel}`);
        return Promise.reject(new Error(`Unauthorized IPC channel: ${channel}`));
      }
      return handler(event, ...args);
    });
  };

  ipcMain.on = (channel, handler) => {
    return originalIpcOn(channel, (event, ...args) => {
      if (!validateIpcChannel(channel, args.length > 0 ? args[0] : null)) {
        console.error(`[IPC Security] Rejected event for channel: ${channel}`);
        return;
      }
      return runIpcListener(channel, handler, event, args);
    });
  };

  ipcMain.once = (channel, handler) => {
    return originalIpcOnce(channel, (event, ...args) => {
      if (!validateIpcChannel(channel, args.length > 0 ? args[0] : null)) {
        console.error(`[IPC Security] Rejected event for channel: ${channel}`);
        return;
      }
      return runIpcListener(channel, handler, event, args);
    });
  };

  // Restart application when configuration file changes
  ipcMain.on("config-file-changed", restartApp);
  // Get current application configuration
  ipcMain.handle("get-config", async () => {
    return config;
  });

  notificationService.initialize();
  notificationHistoryService.initialize();
  screenSharingService.initialize();
  partitionsManager.initialize();

  if (config.multiAccount?.enabled) {
    profilesManager.initialize();
  }

  idleMonitor.initialize();
  customNotificationManager.initialize();

  // Handle user status changes from Teams (e.g., Available, Busy, Away)
  ipcMain.handle("user-status-changed", userStatusChangedHandler);
  // Set application badge count (dock/taskbar notification)
  ipcMain.handle("set-badge-count", setBadgeCountHandler);

  // Receive the optional unified presence result from the Teams renderer.
  // The payload is reduced to status/provider diagnostics before it is retained.
  ipcMain.on("presence-sync-update", (_event, data) => {
    presenceDiagnostics = sanitizePresenceDiagnostics(data);
  });
  // Return the last unified presence snapshot to the diagnostics window.
  ipcMain.handle("presence-sync-get-diagnostics", async () => presenceDiagnostics);

  // Update Dock icon with status overlay on macOS
  ipcMain.on("dock-icon-update", (_event, dataUrl) => {
    if (process.platform === "darwin" && app.dock) {
      if (dataUrl) {
        const img = nativeImage.createFromDataURL(dataUrl);
        app.dock.setIcon(img);
      } else {
        const path = require("node:path");
        const defaultIcon = nativeImage.createFromPath(
          path.join(config.appPath, "assets/icons/icon-256x256.png")
        );
        app.dock.setIcon(defaultIcon);
      }
    }
  });
  // Get application version number
  ipcMain.handle("get-app-version", async () => {
    return config.appVersion;
  });

  // Navigate back in browser history
  ipcMain.on("navigate-back", (event) => {
    const webContents = event.sender;
    if (webContents?.navigationHistory?.canGoBack()) {
      console.debug("Navigating back");
      webContents.navigationHistory.goBack();
    }
  });

  // Navigate forward in browser history
  ipcMain.on("navigate-forward", (event) => {
    const webContents = event.sender;
    if (webContents?.navigationHistory?.canGoForward()) {
      console.debug("Navigating forward");
      webContents.navigationHistory.goForward();
    }
  });

  // Open a notification-history entry in the main window. Resolves the entry's
  // deep link (chat/meeting/channel), marks it read, and focuses Teams.
  ipcMain.handle("notification-history-open", (_event, id) => {
    const entry = notificationHistoryService.getById(id);
    if (entry) {
      notificationHistoryService.markRead(id);
      const deepLink = typeof entry.deepLink === "string" ? entry.deepLink : null;
      if (deepLink) {
        mainAppWindow.navigateToTeamsUrl(deepLink);
      } else {
        mainAppWindow.restoreWindow();
      }
      return Boolean(deepLink);
    }
    mainAppWindow.restoreWindow();
    return false;
  });

  // Get current navigation state (can go back/forward)
  ipcMain.handle("get-navigation-state", (event) => {
    const webContents = event.sender;
    return {
      canGoBack: webContents?.navigationHistory?.canGoBack() || false,
      canGoForward: webContents?.navigationHistory?.canGoForward() || false,
    };
  });

  // Log renderer-side unhandled promise rejections
  ipcMain.on("unhandled-rejection", (_event, errorData) => {
    // Payload is constructed and length-capped in app/browser/preload.js;
    // prior to this handler + the ipcValidator allowlist entry these
    // messages were silently dropped. Fields are run through
    // sanitizeRendererLogField to scrub PII before logging.
    try {
      // Run the noise check on the raw message — the sanitizer may strip
      // query strings / fragments that contain the auth error code.
      const preLoginNoise = isPreLoginAuthNoise(errorData?.message);
      const log = preLoginNoise ? console.debug : console.error;
      log("[Renderer] Unhandled rejection:", {
        message: sanitizeRendererLogField(errorData?.message, "unknown"),
        stack: sanitizeRendererLogField(errorData?.stack),
        timestamp: toFiniteNumber(errorData?.timestamp, Date.now()),
      });
      // Some auth failures only surface as unhandled promise rejections from MSAL
      // token warming (e.g. "interaction_required"/"InteractionRequired" from
      // acquireTokenV2) and never hit console-message or window-error — feed the
      // raw (unsanitized) message to auth-failure detection. Rejections carry no
      // source URL, so detection's trusted-source check is skipped (empty source).
      // The pre-login-noise check above only down-levels the LOG; it must not
      // gate detection: the reliable "InteractionRequired" signal arrives inside
      // these noise-matched messages, so always forward. maybeScheduleAuthRecovery
      // does its own filtering and only acts on InteractionRequired /
      // interaction_required (login_required and AuthFailed are logged, not acted on).
      mainAppWindow.notifyRendererError(errorData?.message, undefined);
    } catch (err) {
      console.error("[Renderer] Failed to log unhandled-rejection:", err);
    }
  });

  // Log renderer-side uncaught window errors
  ipcMain.on("window-error", (_event, errorData) => {
    try {
      const preLoginNoise = isPreLoginAuthNoise(errorData?.message);
      const log = preLoginNoise ? console.debug : console.error;
      log("[Renderer] Window error:", {
        message: sanitizeRendererLogField(errorData?.message, "unknown"),
        filename: sanitizeRendererLogField(errorData?.filename, "") || "",
        lineno: toFiniteNumber(errorData?.lineno, 0),
        colno: toFiniteNumber(errorData?.colno, 0),
        errorStack: sanitizeRendererLogField(errorData?.errorStack),
        timestamp: toFiniteNumber(errorData?.timestamp, Date.now()),
      });
      // Some auth failures only surface as uncaught worker errors (e.g.
      // "Uncaught Error: UPR:") that never hit the console-message path —
      // feed the raw (unsanitized) message to auth-failure detection. As with
      // the unhandled-rejection handler, pre-login-noise down-levelling controls
      // only the log level, never whether detection sees the signal.
      mainAppWindow.notifyRendererError(errorData?.message, errorData?.filename);
    } catch (err) {
      console.error("[Renderer] Failed to log window-error:", err);
    }
  });
} else {
  console.info("App already running");
  app.quit();
}

function restartApp() {
  console.info("Restarting app...");
  app.relaunch();
  app.exit();
}

const MAX_RENDERER_LOG_FIELD_LENGTH = 4096;

/**
 * Sanitizes a renderer-supplied log string before it hits main-process logs.
 * Runs it through the shared PII sanitizer (which scrubs emails, UUIDs,
 * tokens, IPs, URL query strings, user paths, etc.) and length-caps the
 * result. Non-strings fall back to the supplied fallback.
 *
 * Renderer errors from Teams can contain UserId/tenantId/Trace ID/Correlation
 * ID values that match the shared UUID pattern. CLAUDE.md treats account IDs
 * and SSO info as must-not-log.
 *
 * @param {unknown} value - The field value to sanitize.
 * @param {any} fallback - Value to return when `value` is not a string.
 * @returns {string|any} - Sanitized string, or `fallback` for non-strings.
 */
function sanitizeRendererLogField(value, fallback = null) {
  if (typeof value !== "string") return fallback;

  // logSanitizer scrubs URL query strings but not fragments. OAuth implicit-flow
  // tokens land in the fragment (#access_token=…), so strip those first to
  // preserve the previous behaviour before running the shared sanitizer.
  const fragmentStripped = value.replaceAll(
    /(\b[a-z][a-z0-9+.-]*:\/\/[^\s#)'"<>]+)#[^\s)'"<>]*/gi,
    "$1#[redacted]",
  );

  const sanitized = sanitizePii(fragmentStripped);

  return sanitized.length > MAX_RENDERER_LOG_FIELD_LENGTH
    ? `${sanitized.slice(0, MAX_RENDERER_LOG_FIELD_LENGTH)}…`
    : sanitized;
}

/**
 * Coerces a renderer-supplied scalar to a finite number, falling back to a
 * caller-supplied default for anything non-numeric or NaN/Infinity. Prevents
 * arbitrary objects or strings from leaking into main-process logs via the
 * error-forwarding IPC channels.
 *
 * @param {unknown} value - The field value to coerce.
 * @param {number} fallback - Value returned when `value` isn't a finite number.
 * @returns {number}
 */
function toFiniteNumber(value, fallback = 0) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

// Teams floods the renderer with these error signatures whenever no user is
// signed in, until the auth-recovery layer (see app/mainAppWindow/index.js)
// clears stale state and reloads. The recovery layer is the actionable
// channel for these; mirroring them as console.error in our logs just buries
// real issues. Down-leveling to console.debug keeps them available without
// the noise.
const PRE_LOGIN_AUTH_NOISE_PATTERNS = [
  "login_required",
  "aadsts50058",
  "interactionrequired",
  "authfailed",
];

function isPreLoginAuthNoise(message) {
  if (typeof message !== "string") return false;
  const lower = message.toLowerCase();
  return PRE_LOGIN_AUTH_NOISE_PATTERNS.some((p) => lower.includes(p));
}

// A gone renderer (the Teams PWA) is usually unrecoverable — continuing
// leaves a blank or unresponsive window, so quit for a clean restart.
function onRenderProcessGone(event, webContents, details) {
  console.error(`render-process-gone ${JSON.stringify(details)}`);
  app.quit();
}

function onAppTerminated() {
  app.quit();
}

function handleShortcutCommand({ action, shortcut }) {
  if (!shortcut) return;

  const window = mainAppWindow.getWindow();
  if (window && !window.isDestroyed()) {
    sendKeyboardEventToWindow(window, shortcut);
    console.info(`[MQTT] Executed command '${action}' -> ${shortcut}`);
  } else {
    console.warn(`[MQTT] Cannot execute command '${action}': window not available`);
  }
}

function initializeMqtt() {
  mqttClient = new MQTTClient(config);

  app.on('teams-microphone-control-changed', (state) => {
    microphoneControlState = state;
  });

  async function handleGetCalendarCommand({ startDate, endDate }) {
    if (!startDate || !endDate) {
      console.error('[MQTT] get-calendar requires startDate and endDate');
      return;
    }

    if (Number.isNaN(Date.parse(startDate)) || Number.isNaN(Date.parse(endDate))) {
      console.error('[MQTT] get-calendar requires startDate and endDate in valid ISO 8601 format');
      return;
    }

    if (!graphApiClient) {
      console.error('[MQTT] get-calendar failed: Graph API client not initialized');
      return;
    }

    console.info(`[MQTT] Fetching calendar events from ${startDate} to ${endDate}`);

    try {
      const result = await graphApiClient.getCalendarView(startDate, endDate);

      if (result.success) {
        await mqttClient.publishToTopic('calendar', result);
        console.info('[MQTT] Calendar data published to teams/calendar topic');
      } else {
        console.error('[MQTT] Failed to get calendar:', result.error);
      }
    } catch (error) {
      console.error('[MQTT] Error fetching calendar:', error);
    }
  }

  async function handleMqttCommand(command) {
    const { action } = command;

    if (action === 'get-calendar') {
      await handleGetCalendarCommand(command);
    } else if (action === 'mute' || action === 'unmute') {
      const desiredState = action === 'mute' ? 'muted' : 'unmuted';

      if (microphoneControlState === desiredState) {
        console.info(`[MQTT] Ignoring '${action}' command: microphone is already ${desiredState}`);
        return;
      }

      if (microphoneControlState !== 'muted' && microphoneControlState !== 'unmuted') {
        if (command.force === true) {
          console.warn(`[MQTT] Executing '${action}' with unknown microphone control state due to force=true`);
          handleShortcutCommand(command);
          return;
        }

        console.warn(`[MQTT] Ignoring '${action}' command: microphone control state is '${microphoneControlState}'. Use force=true to override.`);
        return;
      }

      handleShortcutCommand(command);
    } else {
      handleShortcutCommand(command);
    }
  }

  mqttClient.on('command', handleMqttCommand);
  mqttClient.initialize();

  mqttMediaStatusService = new MQTTMediaStatusService(mqttClient, config);
  mqttMediaStatusService.initialize();

  if (config.mqtt.homeAssistant?.enabled) {
    haDiscovery = new HomeAssistantDiscovery(mqttClient, config);
    haDiscovery.initialize();
  }
}

// Content-based hash so any reworded or new warning re-surfaces — users can
// only dismiss the exact text they have read.
const ACK_WARNINGS_KEY = "warnings.acknowledged";
function hashWarning(warning) {
  return crypto
    .createHash("sha256")
    .update(warning)
    .digest("hex")
    .slice(0, 16);
}

async function showConfigurationDialogs() {
  if (config.error) {
    await dialog.showMessageBox({
      title: "Configuration Error",
      icon: nativeImage.createFromPath(
        path.join(config.appPath, "assets/icons/setting-error.256x256.png")
      ),
      message: `Error in config file '${config.error}'.\n Loading default configuration`,
    });
  }

  if (!config.warnings || config.warnings.length === 0) return;

  const acknowledged = new Set(
    appConfig.settingsStore.get(ACK_WARNINGS_KEY, [])
  );
  // Hash once per warning and dedupe by hash — identical text in
  // `config.warnings` would otherwise prompt twice.
  const pending = new Map();
  for (const warning of config.warnings) {
    const hash = hashWarning(warning);
    if (acknowledged.has(hash) || pending.has(hash)) continue;
    pending.set(hash, warning);
  }
  if (pending.size === 0) return;

  const icon = nativeImage.createFromPath(
    path.join(config.appPath, "assets/icons/alert-diamond.256x256.png")
  );

  let dirty = false;
  for (const [hash, warning] of pending) {
    const { checkboxChecked } = await dialog.showMessageBox({
      title: "Configuration Warning",
      icon,
      message: warning,
      checkboxLabel: "Don't show this again",
    });
    if (checkboxChecked) {
      acknowledged.add(hash);
      dirty = true;
    }
  }

  if (dirty) {
    appConfig.settingsStore.set(ACK_WARNINGS_KEY, Array.from(acknowledged));
  }
}

function loadMenuToggleSettings() {
  const menuToggleSettings = [
    'disableNotifications',
    'disableNotificationSound',
    'disableNotificationSoundIfNotAvailable',
    'disableNotificationWindowFlash',
    'disableBadgeCount',
    'defaultNotificationUrgency'
  ];

  for (const setting of menuToggleSettings) {
    if (appConfig.legacyConfigStore.has(setting)) {
      config[setting] = appConfig.legacyConfigStore.get(setting);
    }
  }
  // notifications object toggles (grouping/actions/avatar) — live toggles
  if (appConfig.legacyConfigStore.has('notifications')) {
    const stored = appConfig.legacyConfigStore.get('notifications');
    if (stored && typeof stored === 'object') {
      config.notifications = { ...(config.notifications || {}), ...stored };
      if (stored.electron && typeof stored.electron === 'object') {
        config.notifications.electron = {
          ...(config.notifications.electron || {}),
          ...stored.electron,
        };
      }
    }
  }
  // Extension master-toggle selections are persisted in the legacy settings
  // store so the manager UI can enable the feature without manual JSON edits.
  if (appConfig.legacyConfigStore.has('extensions')) {
    const stored = appConfig.legacyConfigStore.get('extensions');
    if (stored && typeof stored === 'object') {
      config.extensions = { ...(config.extensions || {}), ...stored };
    }
  }
  // Presence menu selections are persisted in the legacy settings store so
  // the Debug menu remains live without requiring a config-file edit.
  if (appConfig.legacyConfigStore.has('presence')) {
    const stored = appConfig.legacyConfigStore.get('presence');
    if (stored && typeof stored === 'object') {
      config.presence = { ...(config.presence || {}), ...stored };
      if (stored.businessHours && typeof stored.businessHours === 'object') {
        config.presence.businessHours = {
          ...(config.presence.businessHours || {}),
          ...stored.businessHours,
        };
      }
      if (stored.graphPoll && typeof stored.graphPoll === 'object') {
        config.presence.graphPoll = {
          ...(config.presence.graphPoll || {}),
          ...stored.graphPoll,
        };
      }
    }
  }
}

function initializeGraphApiClient() {
  if (!config.graphApi?.enabled) return;

  graphApiClient = new GraphApiClient(config);
  const mainWindow = mainAppWindow.getWindow();
  if (mainWindow) {
    graphApiClient.initialize(mainWindow);
    console.debug("[GRAPH_API] Graph API client initialized with main window");
  } else {
    console.warn("[GRAPH_API] Main window not available, Graph API client not fully initialized");
  }
  // Wire Graph client into the notification service so Reply actions can call
  // Graph sendChatMessage; service gracefully falls back to deepLink when absent.
  if (graphApiClient && typeof notificationService.setGraphApiClient === "function") {
    notificationService.setGraphApiClient(graphApiClient);
  }

  // Next-meeting tray surface (Phase 3 calendar consumer): poll the Graph
  // calendar and render the current/next meeting in the tray tooltip. Requires
  // graphApi.enabled, nextMeeting.enabled, and a tray icon to be useful.
  const tray = mainAppWindow.getTray();
  if (config.graphApi?.nextMeeting?.enabled && graphApiClient && tray) {
    nextMeetingPoller = new NextMeetingPoller({ client: graphApiClient, config, tray });
    nextMeetingPoller.start();
  }

  // Delta-query calendar sync (Phase 2) backing the Tools > Calendar panel
  // (Phase 3 richer calendar surface). graphApi.calendar.enabled is opt-in;
  // when off, the panel handlers fall back to direct calendarView reads.
  if (graphApiClient) {
    if (config.graphApi?.calendar?.enabled) {
      calendarDeltaSync = new CalendarDeltaSync({ client: graphApiClient, config });
      calendarDeltaSync.start();
    }
    registerCalendarPanelHandlers(ipcMain, {
      client: graphApiClient,
      config,
      deltaSync: calendarDeltaSync,
      // Panel Join → pop-out meeting window when meetupJoinPopOutWindow is
      // enabled; falls back to the main window's deep-link path inside the
      // handler when this returns false.
      joinMeeting: (url) => mainAppWindow.openMeetingWindow(url),
    });

    // Mail preview notifications (Phase 3): announce new inbox mail through
    // the shared NotificationService pipeline. Requires graphApi.enabled,
    // mailPreview.enabled, and Mail.Read consent.
    if (config.graphApi?.mailPreview?.enabled && notificationService) {
      mailPoller = new MailPoller({
        client: graphApiClient,
        config,
        notifier: notificationService,
      });
      mailPoller.start();
    }
  }
}

function initializeQuickChat() {
  const mainWindow = mainAppWindow.getWindow();
  if (!mainWindow) return;

  quickChatManager = new QuickChatManager(config, mainWindow);
  quickChatManager.initialize();
  mainAppWindow.setQuickChatManager(quickChatManager);

  const quickChatShortcut = config.quickChat?.shortcut;
  if (quickChatManager.isEnabled() && quickChatShortcut) {
    const registered = globalShortcut.register(quickChatShortcut, () => {
      quickChatManager.toggle();
    });
    if (registered) {
      console.info('[QuickChat] Global keyboard shortcut registered (works even when app is not focused)');
    } else {
      console.info('[QuickChat] Global shortcut not available; keyboard shortcut works via application menu when app is focused');
    }
  }
}

function initializeCacheManagement() {
  if (!config.cacheManagement?.enabled) return;

  const cacheManager = new CacheManager({
    maxCacheSizeMB: config.cacheManagement?.maxCacheSizeMB || 600,
    cacheCheckIntervalMs:
      config.cacheManagement?.cacheCheckIntervalMs || 60 * 60 * 1000,
    partition: config.partition,
  });
  cacheManager.start();

  app.on("before-quit", () => {
    cacheManager.stop();
  });
}

function initializeAutoUpdater() {
  const mainWindow = mainAppWindow.getWindow();
  if (mainWindow) {
    AutoUpdater.initialize(mainWindow);
  }
}

async function handleAppReady() {
  try {
    perf.mark("handleAppReady:enter");
    await showConfigurationDialogs();
    perf.mark("handleAppReady:dialogsDone");

    process.on("SIGTRAP", onAppTerminated);
    process.on("SIGINT", onAppTerminated);
    process.on("SIGTERM", onAppTerminated);
    process.stdout.on("error", () => {});

    initializeCacheManagement();
    perf.mark("handleAppReady:cacheInit");

    if (config.mqtt?.enabled) {
      initializeMqtt();
    }
    perf.mark("handleAppReady:mqttInit");

    loadMenuToggleSettings();
    notificationHistoryService.setOptions(config.notifications?.history);

    const customBackground = new CustomBackground(app, config);
    customBackground.initialize();

    const customStickers = new CustomStickers(app, config);
    customStickers.initialize();
    perf.mark("handleAppReady:customInit");

    // Smartcard / NSS client-certificate PIN dialog (Linux only, issue #2639).
    // Registered before the main window loads so the handler exists before the
    // first TLS handshake that may need a token PIN.
    if (process.platform === "linux" && config.auth?.clientCertificate?.pinDialog?.enabled) {
      clientCertificate.initialize();
    }

    // Custom CA allowlist (issue #2762). Installed before the main window loads
    // so it covers the very first TLS handshake, and before profile partitions
    // exist so their sessions are caught by the session-created listener.
    certificateModule.installCertificateVerifyProc(config, app, session.defaultSession);
    perf.mark("handleAppReady:certInit");

    await mainAppWindow.onAppReady(appConfig, customBackground, screenSharingService, profilesManager);
    linuxMediaControls.initialize();
    // Keep the tray tooltip unread badge in sync with local notification history.
    mainAppWindow.setNotificationHistoryService(notificationHistoryService);
    perf.mark("handleAppReady:mainWindowReady");

    // Flatpak only: record the background permission with the desktop portal
    // and set the Background Apps status line (issue #2815). No-op elsewhere.
    backgroundPortal.init();

    // Wire per-profile WebContentsView lifecycle once the main window
    // exists. Bootstrap Profile 0 from the legacy partition so a
    // pre-existing Teams login survives the first flag flip (ADR-020).
    if (config.multiAccount?.enabled) {
      const mainWindow = mainAppWindow.getWindow();
      if (mainWindow) {
        profileViewManager = new ProfileViewManager(
          mainWindow,
          profilesManager,
          config,
          mainAppWindow.bindDisplayMediaHandler,
          mainAppWindow.setTitleOverride
        );
        profileViewManager.initialize();
        await profileViewManager.bootstrapProfileZeroIfNeeded();
      } else {
        console.warn(
          "[ProfileViewManager] main window unavailable after onAppReady; multi-account features disabled for this session"
        );
      }
    }

    // Optional Chromium extensions (CRX and unpacked), off by default
    try {
      extensionManager = new ExtensionManager(
        config,
        appConfig.settingsStore,
        appConfig.legacyConfigStore,
      );
      await extensionManager.initialize();
    } catch (e) { console.warn('[Extensions] init failed', e.message); }
    if (process.platform === "linux" && config.auth?.webauthn?.enabled) {
      await WebAuthn.initialize(mainAppWindow.getWindow(), config);
    }
    perf.mark("handleAppReady:webauthnInit");

    initializeGraphApiClient();
    registerGraphApiHandlers(ipcMain, graphApiClient);
    initializeQuickChat();
    registerGlobalShortcuts(config, mainAppWindow, app);
    initializeAutoUpdater();
    perf.mark("handleAppReady:graphQuickChatShortcuts");

    // Attach the download manager after the partition is provisioned by the
    // main window. Issue #2512: without this, file downloads from Teams are
    // silent and the user gets no completion feedback.
    downloadManager.initialize(session.fromPartition(config.partition));
    perf.mark("handleAppReady:downloadInit");

    console.info('[IPC Security] Channel allowlisting enabled');
    console.info(`[IPC Security] ${allowedChannels.size} channels allowlisted`);
    perf.mark("handleAppReady:ready");
    perf.sampleMemory("ready");
    // Opt-in periodic memory sampling — enabled when file logging is on so
    // diagnostics include a 5-minute RSS/heap snapshot without spamming
    // console-only runs. Interval is fixed to avoid a new config knob in 0C.
    if (config.logConfig?.transports?.file?.level) {
      perf.startMemorySampling(5 * 60 * 1000);
    }
  } catch (error) {
    console.error('[STARTUP] Fatal error during app initialization:', { message: error.message, stack: error.stack });
    app.quit();
  }
}

function handleCertificateError(event, webContents, url, error, certificate, callback) {
  certificateModule.onAppCertificateError({
    event,
    webContents,
    url,
    error,
    certificate,
    callback,
    config,
  });
}

async function requestMediaAccess() {
  for (const permission of ["camera", "microphone"]) {
    const status = await systemPreferences
      .askForMediaAccess(permission)
      .catch((err) => {
        console.error(
          `Error while requesting access for "${permission}": ${err}`
        );
      });
    console.debug(
      `mac permission ${permission} asked current status ${status}`
    );
  }
}

function sanitizePresenceDiagnostics(data) {
  const validProviders = new Set(['explicit', 'dom', 'graph', 'calendar', 'meeting', 'presenting']);
  const validKinds = new Set(['explicit', 'dnd', 'busy', 'meeting', 'calendar', 'presenting', 'available', 'dom', 'graph', 'away', 'brb', 'unknown']);
  const sanitizeState = (state) => {
    if (!state || !Number.isInteger(state.status) || state.status < 1 || state.status > 5) return null;
    return {
      status: state.status,
      label: typeof state.label === 'string' ? state.label.slice(0, 64) : null,
      source: typeof state.source === 'string' ? state.source.slice(0, 64) : null,
      kind: validKinds.has(state.kind) ? state.kind : 'unknown',
      provider: validProviders.has(state.provider) ? state.provider : null,
      updatedAt: Number.isFinite(state.updatedAt) ? state.updatedAt : null,
    };
  };
  const providers = Array.isArray(data?.providers) ? data.providers
    .filter((provider) => validProviders.has(provider?.name))
    .map((provider) => ({
      name: provider.name,
      active: provider.active === true,
      status: Number.isInteger(provider.status) && provider.status >= 1 && provider.status <= 5 ? provider.status : null,
      label: typeof provider.label === 'string' ? provider.label.slice(0, 64) : null,
      source: typeof provider.source === 'string' ? provider.source.slice(0, 64) : null,
      kind: validKinds.has(provider.kind) ? provider.kind : null,
      lastSyncAt: Number.isFinite(provider.lastSyncAt) ? provider.lastSyncAt : null,
      lastError: typeof provider.lastError === 'string' ? provider.lastError.slice(0, 64) : null,
      failureCount: Number.isInteger(provider.failureCount) && provider.failureCount >= 0 ? provider.failureCount : 0,
      retryAt: Number.isFinite(provider.retryAt) ? provider.retryAt : null,
    })) : [];
  return {
    enabled: data?.enabled === true,
    current: sanitizeState(data?.current),
    pending: sanitizeState(data?.pending),
    activeProviders: Array.isArray(data?.activeProviders)
      ? data.activeProviders.filter((provider) => validProviders.has(provider))
      : [],
    lastSyncAt: Number.isFinite(data?.lastSyncAt) ? data.lastSyncAt : null,
    providers,
    lastTransitionAt: Number.isFinite(data?.lastTransitionAt) ? data.lastTransitionAt : null,
  };
}

async function userStatusChangedHandler(_event, options) {
  userStatus = options.data.status;

  if (mqttClient) {
    try {
      await mqttClient.publishStatus(userStatus);
    } catch (error) {
      console.error('[MQTT] Failed to publish status:', error);
    }
  }
}

async function setBadgeCountHandler(_event, count) {
  if (!config.disableBadgeCount) {
    app.setBadgeCount(count);
  }
}

function handleGlobalShortcutDisabled() {
  for (const shortcut of config.disableGlobalShortcuts) {
    if (shortcut) {
      globalShortcut.register(shortcut, () => {
        console.debug(`Global shortcut ${shortcut} disabled`);
      });
    }
  }
}

function handleGlobalShortcutDisabledRevert() {
  for (const shortcut of config.disableGlobalShortcuts) {
    if (shortcut) {
      globalShortcut.unregister(shortcut);
    }
  }
}
