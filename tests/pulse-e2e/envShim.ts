// Ensures standalone scripted E2E/load runs can import @/lib/pulse/realtime/*
// without requiring live MongoDB/Redis environment variables.
if (!process.env.MONGODB_URI) {
  process.env.MONGODB_URI = "mongodb://127.0.0.1:27017/ccw-scripted-unused";
}
if (!process.env.REDIS_URL) {
  process.env.REDIS_URL = "redis://127.0.0.1:6379/15";
}
