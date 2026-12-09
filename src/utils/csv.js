/**
 * Shared CSV serialization utilities with RFC 4180 quoting and
 * spreadsheet formula-injection protection.
 */

const FORMULA_TRIGGER_CHARS = /^[=+\-@\t\r]/;

/**
 * Escapes a single CSV cell value:
 * - Converts null/undefined to empty string
 * - Prefixes formula-triggering leading characters with a single quote
 * - Wraps in double quotes and doubles internal quotes when needed
 *
 * @param {unknown} value
 * @returns {string}
 */
export function escapeCsvCell(value) {
  if (value === null || value === undefined) {
    return "";
  }

  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }

  let str = String(value);

  if (FORMULA_TRIGGER_CHARS.test(str)) {
    str = `'${str}`;
  }

  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }

  return str;
}

/**
 * Builds a UTF-8 BOM-prefixed CSV string from headers and row arrays.
 *
 * @param {string[]} headers
 * @param {Array<Array<unknown>>} rows
 * @param {{ includeBom?: boolean }} [options]
 * @returns {string}
 */
export function buildCsv(headers, rows, options = {}) {
  const { includeBom = true } = options;
  const lines = [
    headers.map(escapeCsvCell).join(","),
    ...rows.map((row) => row.map(escapeCsvCell).join(",")),
  ];
  const csv = lines.join("\n");
  return includeBom ? `\uFEFF${csv}` : csv;
}
