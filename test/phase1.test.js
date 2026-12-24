const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  ROLES,
  MEMBER_ROLES,
  hasPermission,
  getPermissions,
  resolveRole,
  canManageMember,
  canDeleteBug,
  canEditComment,
} = require('../utils/permissions');
const {
  STATUSES,
  TRANSITIONS,
  allowedTransitions,
  validateTransition,
  canTransition,
  canRoleSetStatus,
} = require('../utils/workflow');
const { escapeCsvCell, toCsv, bugsToCsv } = require('../utils/csv');
const { normalizeBulkRequest, normalizeBulkUpdates } = require('../utils/bulk');

test('permission matrix: view for all roles, writes gated by role', () => {
  for (const role of ROLES) {
    assert.equal(hasPermission(role, 'view'), true, `${role} can view`);
    assert.equal(hasPermission(role, 'dashboard.view'), true);
    assert.equal(hasPermission(role, 'notifications.view'), true);
    assert.equal(hasPermission(role, 'comment.view'), true);
  }
  // Project update owner/admin; delete owner only.
  assert.deepEqual(ROLES.filter((r) => hasPermission(r, 'project.update')), ['owner', 'admin']);
  assert.deepEqual(ROLES.filter((r) => hasPermission(r, 'project.delete')), ['owner']);
  assert.deepEqual(ROLES.filter((r) => hasPermission(r, 'members.manage')), ['owner', 'admin']);
  assert.deepEqual(ROLES.filter((r) => hasPermission(r, 'audit.view')), ['owner', 'admin']);
  // Module/feature create+update non-viewer, delete owner/admin.
  for (const action of ['module.create', 'module.update', 'feature.create', 'feature.update']) {
    assert.deepEqual(
      ROLES.filter((r) => hasPermission(r, action)),
      ['owner', 'admin', 'qa', 'developer'],
      action
    );
  }
  for (const action of ['module.delete', 'feature.delete']) {
    assert.deepEqual(ROLES.filter((r) => hasPermission(r, action)), ['owner', 'admin'], action);
  }
  // Bug create/update/bulk/import/export + comment create: non-viewer.
  for (const action of ['bug.create', 'bug.update', 'bug.bulkUpdate', 'bug.import', 'bug.export', 'comment.create']) {
    assert.deepEqual(
      ROLES.filter((r) => hasPermission(r, action)),
      ['owner', 'admin', 'qa', 'developer'],
      action
    );
  }
  // Unknown roles/actions never pass.
  assert.equal(hasPermission('superuser', 'view'), false);
  assert.equal(hasPermission('owner', 'nope'), false);
  assert.equal(hasPermission(null, 'view'), false);
});

test('getPermissions flags agree with the matrix', () => {
  const viewer = getPermissions('viewer');
  assert.equal(viewer.canView, true);
  assert.equal(viewer.canCreateBug, false);
  assert.equal(viewer.canExportBugs, false);
  assert.equal(viewer.canViewAudit, false);
  assert.equal(viewer.isViewer, true);
  const admin = getPermissions('admin');
  assert.equal(admin.canUpdateProject, true);
  assert.equal(admin.canDeleteProject, false);
  assert.equal(admin.canManageMembers, true);
  assert.equal(admin.canViewAudit, true);
  const owner = getPermissions('owner');
  assert.equal(owner.canDeleteProject, true);
  assert.equal(owner.isOwner, true);
});

test('legacy members default to developer; owner implicit; non-member null', () => {
  const project = { owner: 'owner1', members: ['legacy1', 'qa1'], isDeleted: false };
  assert.equal(resolveRole({ project, userId: 'owner1' }), 'owner');
  assert.equal(resolveRole({ project, userId: 'legacy1' }), 'developer');
  assert.equal(
    resolveRole({ project, userId: 'qa1', memberRecord: { role: 'qa' } }),
    'qa'
  );
  // Record-only member (array out of sync) still resolves.
  assert.equal(
    resolveRole({ project, userId: 'viewer1', memberRecord: { role: 'viewer' } }),
    'viewer'
  );
  assert.equal(resolveRole({ project, userId: 'outsider' }), null);
  assert.equal(resolveRole({ project: { ...project, isDeleted: true }, userId: 'owner1' }), null);
  assert.deepEqual(MEMBER_ROLES, ['admin', 'qa', 'developer', 'viewer']);
});

test('member management: admin cannot modify owner or grant owner', () => {
  assert.equal(canManageMember('admin', { targetRole: 'developer', newRole: 'qa' }), true);
  assert.equal(canManageMember('admin', { targetRole: 'owner', newRole: 'admin' }), false);
  assert.equal(canManageMember('admin', { targetRole: null, newRole: 'owner' }), false);
  assert.equal(canManageMember('owner', { newRole: 'owner' }), false);
  assert.equal(canManageMember('owner', { targetRole: 'admin', newRole: 'viewer' }), true);
  assert.equal(canManageMember('qa', { newRole: 'viewer' }), false);
  assert.equal(canManageMember('viewer', { newRole: 'viewer' }), false);
});

test('bug delete/restore and comment edit/delete scoped rules', () => {
  assert.equal(canDeleteBug('owner', false), true);
  assert.equal(canDeleteBug('admin', false), true);
  assert.equal(canDeleteBug('qa', true), true); // reporter, non-viewer
  assert.equal(canDeleteBug('developer', true), true);
  assert.equal(canDeleteBug('developer', false), false);
  assert.equal(canDeleteBug('viewer', true), false); // viewer reporter cannot
  assert.equal(canEditComment('developer', true), true); // author
  assert.equal(canEditComment('developer', false), false);
  assert.equal(canEditComment('admin', false), true);
  assert.equal(canEditComment('owner', false), true);
  assert.equal(canEditComment(null, true), false);
});

test('workflow graph matches the contract exactly', () => {
  assert.deepEqual(STATUSES, [
    'Open', 'Assigned', 'In Progress', 'Fixed', 'Ready for Retest',
    'Verified', 'Resolved', 'Reopened', 'Closed',
  ]);
  assert.deepEqual(TRANSITIONS, {
    Open: ['Assigned', 'In Progress', 'Closed'],
    Assigned: ['Open', 'In Progress', 'Closed'],
    'In Progress': ['Assigned', 'Fixed', 'Resolved', 'Closed', 'Open'],
    Fixed: ['Ready for Retest', 'Reopened', 'Closed'],
    'Ready for Retest': ['Verified', 'Reopened', 'In Progress'],
    Verified: ['Closed', 'Reopened'],
    Resolved: ['Ready for Retest', 'Verified', 'Reopened', 'Closed'],
    Reopened: ['Assigned', 'In Progress', 'Closed'],
    Closed: ['Reopened'],
  });
  // Same-status is always allowed structurally.
  for (const status of STATUSES) {
    assert.equal(canTransition(status, status), true, status);
    assert.ok(allowedTransitions(status).includes(status));
  }
  assert.equal(canTransition('Open', 'Verified'), false);
  assert.equal(canTransition('Closed', 'Open'), false);
  assert.equal(canTransition('Fixed', 'Ready for Retest'), true);
  assert.equal(canTransition('Ready for Retest', 'Verified'), true);
});

test('transitions are role-aware: Verified/Closed qa+, Fixed/Resolved non-viewer, viewer none', () => {
  assert.equal(canRoleSetStatus('qa', 'Verified'), true);
  assert.equal(canRoleSetStatus('developer', 'Verified'), false);
  assert.equal(canRoleSetStatus('developer', 'Closed'), false);
  assert.equal(canRoleSetStatus('admin', 'Closed'), true);
  assert.equal(canRoleSetStatus('developer', 'Fixed'), true);
  assert.equal(canRoleSetStatus('developer', 'Resolved'), true);
  assert.equal(canRoleSetStatus('viewer', 'Fixed'), false);
  assert.equal(canRoleSetStatus('viewer', 'Open'), false);

  // Structurally valid but role-forbidden -> forbidden (403), not invalid.
  const forbidden = validateTransition('Ready for Retest', 'Verified', 'developer');
  assert.equal(forbidden.ok, false);
  assert.equal(forbidden.reason, 'forbidden');
  assert.ok(forbidden.allowed.includes('Verified'));

  // Structurally invalid -> invalid (400) with allowed list.
  const invalid = validateTransition('Open', 'Verified', 'qa');
  assert.equal(invalid.ok, false);
  assert.equal(invalid.reason, 'invalid');
  assert.deepEqual(invalid.allowed, ['Open', 'Assigned', 'In Progress', 'Closed']);

  assert.equal(validateTransition('In Progress', 'Fixed', 'developer').ok, true);
  assert.equal(validateTransition('In Progress', 'Fixed', 'viewer').ok, false);
  assert.deepEqual(allowedTransitions('Open', 'viewer'), []);
  // Developer cannot close from Open, so Closed is filtered from their list.
  assert.deepEqual(allowedTransitions('Open', 'developer'), ['Open', 'Assigned', 'In Progress']);
  assert.deepEqual(allowedTransitions('Open', 'qa'), ['Open', 'Assigned', 'In Progress', 'Closed']);
});

test('bulk helpers validate envelope, allowlist, enums and cap', () => {
  const id = '507f1f77bcf86cd799439011';
  const ok = normalizeBulkRequest({
    ids: [id, id],
    updates: { status: 'Fixed', severity: 'Critical', owner: 'x', isDeleted: true },
  });
  assert.deepEqual(ok.ids, [id]); // deduped
  assert.deepEqual(ok.updates, { status: 'Fixed', severity: 'Critical' }); // allowlist

  assert.match(normalizeBulkRequest({ ids: [], updates: { status: 'Fixed' } }).error, /non-empty/);
  assert.match(
    normalizeBulkRequest({ ids: Array(101).fill(id), updates: { status: 'Fixed' } }).error,
    /max 100/
  );
  assert.match(normalizeBulkRequest({ ids: [id], updates: {} }).error, /at least one/);
  assert.match(normalizeBulkRequest({ ids: [id], updates: { title: 'x' } }).error, /at least one/);
  assert.match(normalizeBulkUpdates({ status: 'Nope' }).error, /Invalid status/);
  assert.match(normalizeBulkUpdates({ severity: 'Blocker' }).error, /Invalid severity/);
  assert.match(normalizeBulkUpdates({ environment: 'Mars' }).error, /Invalid environment/);
  assert.match(normalizeBulkUpdates({ priority: 'Urgent' }).error, /Invalid priority/);
  assert.match(normalizeBulkUpdates({ assignedTo: 'nope' }).error, /Invalid assignedTo/);
  assert.match(normalizeBulkUpdates({ dueDate: 'not-a-date' }).error, /Invalid dueDate/);
  assert.match(normalizeBulkUpdates({ buildVersion: 'x'.repeat(101) }).error, /buildVersion/);

  const cleared = normalizeBulkUpdates({ assignedTo: '', dueDate: null, buildVersion: null });
  assert.deepEqual(cleared.updates, { assignedTo: null, dueDate: null, buildVersion: '' });
  const dated = normalizeBulkUpdates({ dueDate: '2027-01-15' });
  assert.ok(dated.updates.dueDate instanceof Date);
});

test('CSV escaping: quoting, embedded quotes/newlines, formula injection', () => {
  assert.equal(escapeCsvCell('plain'), 'plain');
  assert.equal(escapeCsvCell('a,b'), '"a,b"');
  assert.equal(escapeCsvCell('say "hi"'), '"say ""hi"""');
  assert.equal(escapeCsvCell('line1\nline2'), '"line1\nline2"');
  assert.equal(escapeCsvCell(null), '');
  assert.equal(escapeCsvCell(undefined), '');
  assert.equal(escapeCsvCell('=2+2'), "'=2+2");
  assert.equal(escapeCsvCell('+cmd'), "'+cmd");
  assert.equal(escapeCsvCell('-cmd'), "'-cmd");
  assert.equal(escapeCsvCell('@cmd'), "'@cmd");
  assert.equal(escapeCsvCell(['a', 'b']), 'a; b');
  assert.equal(
    escapeCsvCell(new Date('2027-01-15T00:00:00.000Z')),
    '2027-01-15T00:00:00.000Z'
  );

  const csv = toCsv([{ a: 'x,y', b: '=evil' }], [
    { key: 'a', label: 'A' },
    { key: 'b', label: 'B' },
  ]);
  assert.equal(csv, 'A,B\r\n"x,y",\'=evil\r\n');
});

test('bugsToCsv includes Phase 1 fields and escapes titles', () => {
  const csv = bugsToCsv([
    {
      bugId: 'BUG-001',
      title: 'Crash, on "save"',
      description: '=formula',
      status: 'Ready for Retest',
      priority: 'High',
      severity: 'Critical',
      type: 'Bug',
      environment: 'Production',
      buildVersion: '2.1.0',
      dueDate: new Date('2027-02-01T00:00:00.000Z'),
      project: { name: 'Alpha' },
      module: { name: 'Auth' },
      feature: null,
      assignedTo: { name: 'Dev One' },
      createdBy: { name: 'QA One' },
      watchers: [{ name: 'Watcher A' }, { name: 'Watcher B' }],
      tags: ['login'],
      createdAt: new Date('2027-01-01T00:00:00.000Z'),
      updatedAt: new Date('2027-01-02T00:00:00.000Z'),
    },
  ]);
  const [header, row] = csv.trim().split('\r\n');
  assert.match(header, /Severity/);
  assert.match(header, /Environment/);
  assert.match(header, /Build Version/);
  assert.match(header, /Due Date/);
  assert.match(header, /Watchers/);
  assert.ok(row.includes('"Crash, on ""save"""'));
  assert.ok(row.includes("'=formula"));
  assert.ok(row.includes('Ready for Retest'));
  assert.ok(row.includes('Watcher A; Watcher B'));
});
