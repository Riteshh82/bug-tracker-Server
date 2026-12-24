const mongoose = require('mongoose');

const connectDB = async () => {
  const uri = process.env.MONGO_URI;
  if (!uri) throw new Error('MONGO_URI is not defined in .env');
  if (uri.includes('localhost') || uri.includes('127.0.0.1')) {
    console.warn('Using local MongoDB. If connection fails, use a MongoDB Atlas URI instead.');
  }
  mongoose.set('strictQuery', true);
  await mongoose.connect(uri, {
    serverSelectionTimeoutMS: 10000,
    socketTimeoutMS: 45000,
  });
  console.log('MongoDB Connected');
};

module.exports = connectDB;
