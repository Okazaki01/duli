// Application transport capacity, independent of provider context and output settings.
// Requests beyond this capacity fail explicitly instead of dropping earlier content.
export const harnessTransportBytes = 64 * 1024 * 1024;
