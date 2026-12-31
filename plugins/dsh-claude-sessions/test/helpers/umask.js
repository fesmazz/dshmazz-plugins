/**
 * Import this in every test file that makes files, directly or through a helper: a
 * login with umask 002 or 000 would otherwise give each file a mode that the
 * plugin warns about or refuses. A mode that a test is about is set with `chmod`.
 */

process.umask(0o022)
