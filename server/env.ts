import dotenv from 'dotenv';

// Never override platform-injected environment variables with a local .env file.
dotenv.config({ override: false });
