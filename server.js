require('dotenv').config();
const express = require('express');
const http = require('http');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const { Server } = require('socket.io');
const cors = require('cors');
const morgan = require('morgan');
const path = require('path');
const fs = require('fs');

const connectDB = require('./config/db');
const errorHandler = require('./middleware/errorHandler');
const User = require('./models/User');
const { parseAllowedOrigins, isOriginAllowed } = require('./utils/helpers');
const authRoutes = require('./routes/auth');
const projectRoutes = require('./routes/projects');
const featureRoutes = require('./routes/features');
const bugRoutes = require('./routes/bugs');
const commentRoutes = require('./routes/comments');
const dashboardRoutes = require('./routes/dashboard');
const notificationRoutes = require('./routes/notifications');
const uploadRoutes = require('./routes/uploads');

// Fail fast on missing configuration instead of at first login.
for (const key of ['MONGO_URI', 'JWT_SECRET']) {
  if (!process.env[key]) {
    console.error(`${key} is not defined in .env (see .env.example)`);
    process.exit(1);
  }
}

const isProd = process.env.NODE_ENV === 'production';
// Exact origin allowlist (CLIENT_URLS, falling back to CLIENT_URL, plus the
// localhost dev client). No wildcard subdomains with credentials.
const allowedOrigins = parseAllowedOrigins(process.env);
const corsOrigin = (origin, callback) => {
  // Disallowed origins simply get no CORS headers (not a 500).
  callback(null, isOriginAllowed(origin, allowedOrigins));
};

const app = express();
app.disable('x-powered-by');
if (process.env.TRUST_PROXY === 'true') app.set('trust proxy', 1);

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: corsOrigin, credentials: true },
});
app.set('io', io);

// Socket identity comes from the verified JWT in the handshake
// (auth: { token }); the server joins the socket to its own private room.
// Any client-sent join_room is ignored.
io.use(async (socket, next) => {
  try {
    const token =
      socket.handshake.auth?.token ||
      (socket.handshake.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!token) return next(new Error('Authentication required'));
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    const user = await User.findById(decoded.id).select('_id isActive');
    if (!user || !user.isActive) return next(new Error('User not found or inactive'));
    socket.data.userId = String(user._id);
    next();
  } catch {
    next(new Error('Invalid or expired token'));
  }
});

io.on('connection', (socket) => {
  socket.join(`user:${socket.data.userId}`);
  if (!isProd) console.log(`Socket connected: ${socket.id} (user ${socket.data.userId})`);
});

app.use(cors({ origin: corsOrigin, credentials: true }));

// Security headers (no extra dependency needed for an API).
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
  if (isProd) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));
if (!isProd) app.use(morgan('dev'));

const uploadsDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });

// Screenshots are served only through signed, expiring URLs.
app.use('/api/uploads', uploadRoutes);
app.use('/api/auth', authRoutes);
app.use('/api/projects', projectRoutes);
app.use('/api/modules/:moduleId/features', featureRoutes);
app.use('/api/bugs', bugRoutes);
app.use('/api/comments', commentRoutes);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/notifications', notificationRoutes);

app.get('/api/health', (req, res) =>
  res.json({
    success: true,
    status: 'ok',
    db: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected',
    timestamp: new Date(),
  })
);

app.use((req, res) =>
  res.status(404).json({ success: false, message: 'Route not found' })
);
app.use(errorHandler);

const PORT = process.env.PORT || 5001;

const start = async () => {
  try {
    await connectDB();
  } catch (err) {
    console.error(`MongoDB connection error: ${err.message}`);
    process.exit(1);
  }
  server.listen(PORT, () => console.log(`Server running on port ${PORT}`));
};

if (require.main === module) start();

const shutdown = () => {
  server.close(async () => {
    await mongoose.connection.close().catch(() => {});
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 10000).unref();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

module.exports = { app, server, io };
