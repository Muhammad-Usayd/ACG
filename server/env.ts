import dotenv from 'dotenv';

// In development, allow local .env updates to override stale container environment variables.
// In production, platform-configured environment variables take precedence.
dotenv.config({ override: process.env.NODE_ENV !== 'production' });
