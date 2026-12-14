## Vercel build instructions for backend

This branch adds `vercel-build` and `postinstall` scripts so that Prisma client is generated and migrations are applied during the Vercel build step.

When creating the Vercel project for the backend, set the following Build & Development Settings:

- Root Directory: backend
- Build Command: npm run vercel-build
- Output Directory: dist

Set the following Environment Variables (Preview + Production as appropriate):
- DATABASE_URL: (Neon/Postgres connection string)
- JWT_SECRET: (>= 32 chars)
- FRONTEND_URL: https://hkfe.vercel.app
- EMAIL_SERVICE: resend
- RESEND_API_KEY: (your Resend API key; keep it in Vercel Environment Variables and never commit it)
- EMAIL_FROM: (sender address on a domain verified with Resend, e.g. `HKFES Trading <noreply@your-verified-domain.com>`)

Set these variables for every Vercel environment that needs to send email. Resend must accept the message before OTP delivery is reported as successful. For local development or automated tests, `EMAIL_SERVICE=console` logs messages instead of delivering them; do not use console mode in production.

After setting envs, redeploy the project.
