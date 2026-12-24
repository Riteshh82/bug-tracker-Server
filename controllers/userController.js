const User = require('../models/User');
const { normalizeEmail, isPlainQueryValue } = require('../utils/helpers');
const { getProjectAccess, ensureMemberRecords, notFound, badRequest } = require('../utils/access');
const { LEGACY_MEMBER_ROLE } = require('../utils/permissions');

const MINIMAL_FIELDS = 'name email role avatar';

// GET /api/auth/users?projectId=<id>  -> owner + members of a project the
//                                        caller can access (assignee/mention lists)
// GET /api/auth/users?search=<email>  -> exact-email match only (invite flow)
// GET /api/auth/users                 -> empty list (no user directory)
const getUsers = async (req, res, next) => {
  try {
    const { projectId, search } = req.query;
    if (!isPlainQueryValue(projectId) || !isPlainQueryValue(search)) {
      return badRequest(res, 'Invalid query');
    }

    if (projectId) {
      const access = await getProjectAccess(projectId, req.user._id);
      if (!access) return notFound(res, 'Project not found');
      const { project } = access;
      const records = await ensureMemberRecords(project);
      const roleByUser = new Map(records.map((r) => [String(r.user), r.role]));
      const ids = [project.owner, ...(project.members || [])];
      const users = await User.find({ _id: { $in: ids }, isActive: true }).select(MINIMAL_FIELDS);
      const withProjectRole = users.map((user) => ({
        ...user.toObject(),
        projectRole:
          String(user._id) === String(project.owner)
            ? 'owner'
            : roleByUser.get(String(user._id)) || LEGACY_MEMBER_ROLE,
      }));
      return res.json({ success: true, users: withProjectRole, myRole: access.role, permissions: access.permissions });
    }

    if (search) {
      const email = normalizeEmail(search);
      const users = email
        ? await User.find({ email, isActive: true }).select(MINIMAL_FIELDS)
        : [];
      return res.json({ success: true, users });
    }

    return res.json({ success: true, users: [] });
  } catch (err) { next(err); }
};

module.exports = { getUsers };
