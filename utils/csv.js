'use strict';

/** Pure CSV helpers for bug export. */

const FORMULA_PREFIX = /^[=+\-@\t\r]/;

/**
 * Escape one CSV cell (RFC 4180 quoting) and neutralize spreadsheet formula
 * injection: cells starting with =, +, -, @ (or tab/CR) get a leading
 * apostrophe so Excel/Sheets treat them as text, not formulas.
 */
const escapeCsvCell = (value) => {
  if (value === null || value === undefined) return '';
  let text;
  if (value instanceof Date) text = Number.isNaN(value.getTime()) ? '' : value.toISOString();
  else if (Array.isArray(value)) text = value.join('; ');
  else text = String(value);
  if (FORMULA_PREFIX.test(text)) text = `'${text}`;
  if (/[",\n\r]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
};

const toCsv = (rows, columns) => {
  const header = columns.map((c) => escapeCsvCell(c.label)).join(',');
  const lines = (rows || []).map((row) =>
    columns.map((c) => escapeCsvCell(typeof c.value === 'function' ? c.value(row) : row[c.key])).join(',')
  );
  return [header, ...lines].join('\r\n') + '\r\n';
};

const nameOf = (value) => {
  if (!value) return '';
  if (typeof value === 'object') return value.name || value.email || String(value._id || '');
  return String(value);
};

const BUG_EXPORT_COLUMNS = [
  { key: 'bugId', label: 'Bug ID' },
  { key: 'title', label: 'Title' },
  { key: 'description', label: 'Description' },
  { key: 'status', label: 'Status' },
  { key: 'priority', label: 'Priority' },
  { key: 'severity', label: 'Severity' },
  { key: 'type', label: 'Type' },
  { key: 'environment', label: 'Environment' },
  { key: 'buildVersion', label: 'Build Version' },
  { key: 'dueDate', label: 'Due Date' },
  { label: 'Project', value: (bug) => nameOf(bug.project) },
  { label: 'Module', value: (bug) => nameOf(bug.module) },
  { label: 'Feature', value: (bug) => nameOf(bug.feature) },
  { label: 'Assigned To', value: (bug) => nameOf(bug.assignedTo) },
  { label: 'Reporter', value: (bug) => nameOf(bug.createdBy) },
  { label: 'Watchers', value: (bug) => (bug.watchers || []).map(nameOf).filter(Boolean) },
  { label: 'Tags', value: (bug) => bug.tags || [] },
  { key: 'createdAt', label: 'Created At' },
  { key: 'updatedAt', label: 'Updated At' },
];

const bugsToCsv = (bugs) => toCsv(bugs, BUG_EXPORT_COLUMNS);

module.exports = { escapeCsvCell, toCsv, bugsToCsv, BUG_EXPORT_COLUMNS };
