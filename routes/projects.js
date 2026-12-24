const express = require('express');
const router = express.Router();
const { protect } = require('../middleware/auth');
const {
  getProjects, createProject, getProject, updateProject, deleteProject,
  getMembers, addMember, updateMemberRole, removeMember, getAudit,
} = require('../controllers/projectController');
const { getModules, createModule, updateModule, deleteModule } = require('../controllers/moduleController');

router.use(protect);

router.route('/').get(getProjects).post(createProject);
router.route('/:id').get(getProject).put(updateProject).patch(updateProject).delete(deleteProject);
router.get('/:id/members', getMembers);
router.post('/:id/members', addMember);
router.patch('/:id/members/:userId', updateMemberRole);
router.delete('/:id/members/:userId', removeMember);
router.get('/:id/audit', getAudit);

// Modules nested under project
router.get('/:projectId/modules', getModules);
router.post('/:projectId/modules', createModule);
router.put('/:projectId/modules/:id', updateModule);
router.patch('/:projectId/modules/:id', updateModule);
router.delete('/:projectId/modules/:id', deleteModule);

module.exports = router;
