/**
 * Create (or promote) the first Admin account.
 *
 * Self-registration always creates a Developer, so an Admin can only be made
 * here, from environment variables you supply — no credentials are baked in:
 *
 *   SEED_ADMIN_NAME="Your Name" \
 *   SEED_ADMIN_EMAIL="you@example.com" \
 *   SEED_ADMIN_PASSWORD="a-strong-password" \
 *   npm run seed
 *
 * If the email already exists, the account is promoted to Admin and
 * re-activated; its password is only changed when
 * SEED_ADMIN_RESET_PASSWORD=true.
 */
require('dotenv').config();
const mongoose = require('mongoose');
const connectDB = require('../config/db');
const User = require('../models/User');
const { normalizeEmail } = require('../utils/helpers');

const main = async () => {
  const name = (process.env.SEED_ADMIN_NAME || '').trim();
  const email = normalizeEmail(process.env.SEED_ADMIN_EMAIL);
  const password = process.env.SEED_ADMIN_PASSWORD || '';

  if (!name || !email || password.length < 8) {
    console.error(
      'Set SEED_ADMIN_NAME, SEED_ADMIN_EMAIL and SEED_ADMIN_PASSWORD (min 8 characters). See .env.example.'
    );
    process.exit(1);
  }

  await connectDB();
  try {
    const existing = await User.findOne({ email });
    if (existing) {
      existing.role = 'Admin';
      existing.isActive = true;
      if (process.env.SEED_ADMIN_RESET_PASSWORD === 'true') {
        existing.password = password;
      }
      await existing.save();
      console.log(`Promoted existing user ${email} to Admin.`);
    } else {
      await User.create({ name, email, password, role: 'Admin' });
      console.log(`Created Admin user ${email}.`);
    }
  } finally {
    await mongoose.connection.close();
  }
};

main().catch((err) => {
  console.error('Seed failed:', err.message);
  process.exit(1);
});
