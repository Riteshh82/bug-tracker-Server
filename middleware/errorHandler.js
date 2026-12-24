// Every error leaves as { success: false, message }. Internal (500) details
// are masked outside development so stack traces / DB errors never leak.
const errorHandler = (err, req, res, next) => {
  const isDev = process.env.NODE_ENV === 'development';
  console.error('Error:', isDev ? err : err.message);

  if (err.name === 'ValidationError') {
    const messages = Object.values(err.errors || {}).map((e) => e.message);
    return res.status(400).json({ success: false, message: messages.join(', ') || 'Validation failed' });
  }
  if (err.name === 'CastError') {
    return res.status(400).json({ success: false, message: 'Invalid id' });
  }
  if (err.code === 11000) {
    const field = err.keyValue ? Object.keys(err.keyValue)[0] : 'Field';
    return res.status(400).json({ success: false, message: `${field} already exists` });
  }
  if (err.name === 'JsonWebTokenError' || err.name === 'TokenExpiredError') {
    return res.status(401).json({ success: false, message: 'Invalid or expired token' });
  }
  if (err.name === 'MulterError') {
    const messages = {
      LIMIT_FILE_SIZE: 'File too large (max 10MB)',
      LIMIT_FILE_COUNT: 'Too many files (max 5)',
      LIMIT_UNEXPECTED_FILE: 'Unexpected file field',
    };
    return res.status(400).json({ success: false, message: messages[err.code] || 'Upload failed' });
  }
  if (err.type === 'entity.too.large') {
    return res.status(413).json({ success: false, message: 'Request body too large' });
  }
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return res.status(400).json({ success: false, message: 'Invalid JSON body' });
  }

  const statusCode = err.statusCode || err.status || 500;
  if (statusCode < 500) {
    return res.status(statusCode).json({ success: false, message: err.message || 'Request failed' });
  }
  return res.status(500).json({
    success: false,
    message: isDev ? err.message || 'Internal Server Error' : 'Internal Server Error',
    ...(isDev && { stack: err.stack }),
  });
};

module.exports = errorHandler;
