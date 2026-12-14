'use strict';

const DEFAULT_APP_TITLE = "Microsoft Teams";

/**
 * Applies the optional appTitle to a page title so multiple app instances can
 * be told apart in taskbars and Alt+Tab. The default title leaves the page
 * title untouched. Pure, so the main window and the multi-account profile
 * views format titles the same way.
 * @param {string} title
 * @param {string} [appTitle]
 * @returns {string}
 */
function formatWindowTitle(title, appTitle) {
  if (typeof title !== "string") return title;
  if (!appTitle || appTitle === DEFAULT_APP_TITLE) return title;
  return title.endsWith(DEFAULT_APP_TITLE)
    ? title.slice(0, -DEFAULT_APP_TITLE.length) + appTitle
    : `${title} - ${appTitle}`;
}

module.exports = { formatWindowTitle, DEFAULT_APP_TITLE };
