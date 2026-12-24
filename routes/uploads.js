const express = require('express');
const path = require('path');
const fs = require('fs');
const { verifySignedUpload } = require('../utils/helpers');

const router = express.Router();
const uploadsDir = path.join(__dirname, '..', 'uploads');

const CONTENT_TYPES = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
};

// Signed, expiring download for screenshots. The signature (HMAC over
// "<filename>.<exp>" with JWT_SECRET) replaces public static serving, so
// files are not reachable by guessing a URL and links stop working.
router.get('/:filename', (req, res) => {
  const filename = path.basename(req.params.filename || '');
  const { exp, sig } = req.query;
  if (
    filename !== req.params.filename ||
    !verifySignedUpload(filename, exp, sig, process.env.JWT_SECRET)
  ) {
    return res.status(403).json({ success: false, message: 'Invalid or expired link' });
  }
  const filePath = path.join(uploadsDir, filename);
  if (!filePath.startsWith(uploadsDir + path.sep) || !fs.existsSync(filePath)) {
    return res.status(404).json({ success: false, message: 'File not found' });
  }
  res.setHeader(
    'Content-Type',
    CONTENT_TYPES[path.extname(filename).toLowerCase()] || 'application/octet-stream'
  );
  res.setHeader('Content-Disposition', 'inline');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.setHeader('Cache-Control', 'private, max-age=300');
  res.sendFile(filePath);
});

module.exports = router;
