/**
 * Chromium's `/v` regexp mode rejects a bare `-` at the end of a character
 * class, even though `/u` accepts it. Keep the dash escaped so native form
 * validation does not fail with "Invalid regular expression".
 */
export const SETUP_USERNAME_PATTERN = '[A-Za-z0-9._\\-]+';

