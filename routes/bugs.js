const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const { protect } = require('../middleware/auth');
const upload = require('../middleware/upload');
const rateLimit = require('../middleware/rateLimit');
const { getBugs, createBug, getBug, updateBug, deleteBug, restoreBug, permanentlyDeleteBug, getBugActivity, bulkUpdateBugs, exportBugs, importBugs, downloadTemplate } = require('../controllers/bugController');
const { getComments, addComment } = require('../controllers/commentController');

// Memory storage multer for Excel imports (no disk write needed).
// Extension and MIME type must agree; some browsers send octet-stream for
// .xlsx, which is accepted only with the matching extension.
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const XLS_MIME = 'application/vnd.ms-excel';
const xlsxUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const ok =
      (ext === '.xlsx' && [XLSX_MIME, 'application/octet-stream'].includes(file.mimetype)) ||
      (ext === '.xls' && [XLS_MIME, 'application/octet-stream'].includes(file.mimetype));
    if (ok) return cb(null, true);
    const err = new Error('Only .xlsx and .xls files are allowed');
    err.statusCode = 400;
    cb(err);
  },
});

const importLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 20 });

router.use(protect);

router.route('/').get(getBugs).post(upload.array('screenshots', 5), createBug);
// Literal routes before /:id so 'bulk'/'export' are never treated as bug ids.
router.patch('/bulk', bulkUpdateBugs);
router.get('/export', exportBugs);
router.get('/import/template', downloadTemplate);
router.post('/import', importLimiter, xlsxUpload.single('file'), importBugs);
router.route('/:id').get(getBug).put(updateBug).patch(updateBug).delete(deleteBug);
router.put('/:id/restore', restoreBug);
router.delete('/:id/permanent', permanentlyDeleteBug);
router.get('/:id/activity', getBugActivity);
router.get('/:bugId/comments', getComments);
router.post('/:bugId/comments', addComment);

module.exports = router;
