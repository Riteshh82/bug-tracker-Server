const jwt = require('jsonwebtoken');
const { validationResult } = require('express-validator');
const User = require('../models/User');
const { normalizeEmail, pick } = require('../utils/helpers');

const generateToken = (id) => {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET is not defined in .env');
  return jwt.sign({ id }, secret, { expiresIn: process.env.JWT_EXPIRE || '7d' });
};

const validationError = (req, res) => {
  const errors = validationResult(req);
  if (errors.isEmpty()) return false;
  res.status(400).json({
    success: false,
    message: errors.array().map((e) => e.msg).join(', '),
  });
  return true;
};

const register = async (req, res, next) => {
  try {
    if (validationError(req, res)) return;
    const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
    const email = normalizeEmail(req.body.email);
    const password = req.body.password;
    if (!name || !email || typeof password !== 'string' || password.length < 8) {
      return res.status(400).json({
        success: false,
        message: 'Name, a valid email and a password of at least 8 characters are required',
      });
    }
    const existing = await User.findOne({ email });
    if (existing) {
      return res.status(400).json({ success: false, message: 'Email already registered' });
    }
    // Role is never taken from the client: self-registration is always a
    // Developer. Admins are created with `npm run seed` (see README).
    const user = await User.create({ name, email, password, role: 'Developer' });
    res.status(201).json({ success: true, token: generateToken(user._id), user: user.toJSON() });
  } catch (err) { next(err); }
};

const login = async (req, res, next) => {
  try {
    if (validationError(req, res)) return;
    const email = normalizeEmail(req.body.email);
    const password = req.body.password;
    if (!email || typeof password !== 'string' || !password) {
      return res.status(400).json({ success: false, message: 'Email and password are required' });
    }
    const user = await User.findOne({ email });
    if (!user || !(await user.matchPassword(password))) {
      return res.status(401).json({ success: false, message: 'Invalid credentials' });
    }
    if (!user.isActive) {
      return res.status(403).json({ success: false, message: 'Account is inactive' });
    }
    res.json({ success: true, token: generateToken(user._id), user: user.toJSON() });
  } catch (err) { next(err); }
};

const getMe = async (req, res) => {
  res.json({ success: true, user: req.user });
};

const updateProfile = async (req, res, next) => {
  try {
    const updates = pick(req.body, ['name', 'avatar']);
    if (updates.name !== undefined) {
      if (typeof updates.name !== 'string' || !updates.name.trim() || updates.name.length > 100) {
        return res.status(400).json({ success: false, message: 'A valid name is required' });
      }
      updates.name = updates.name.trim();
    }
    if (updates.avatar !== undefined) {
      if (
        typeof updates.avatar !== 'string' ||
        updates.avatar.length > 2048 ||
        (updates.avatar !== '' && !/^https?:\/\//i.test(updates.avatar))
      ) {
        return res.status(400).json({ success: false, message: 'Avatar must be an http(s) URL' });
      }
    }
    const user = await User.findByIdAndUpdate(req.user._id, updates, {
      new: true,
      runValidators: true,
    }).select('-password');
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });
    res.json({ success: true, user });
  } catch (err) { next(err); }
};

module.exports = { register, login, getMe, updateProfile };
