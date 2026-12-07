/**
 * Errors whose message is written to be shown to the user: static, safe by
 * construction and free of request content, tokens and internal paths. The
 * CLI prints exactly these messages plus the typed KitaPlus client errors;
 * everything unexpected stays opaque.
 */
export class CliError extends Error {}
