// scripts/check-env.js — optional sanity checks before starting in production
if (process.env.NODE_ENV === 'production' && !process.env.PORT) {
  console.warn('NODE_ENV=production but PORT is not set. Defaulting to 3000.');
}
