# CNTN — Private Community Status App

A small, invite-only app that lets a close friend group share who is heading to their usual meetup spot, see live statuses, and send a "let's assemble" push alert. Built as a React + Vite PWA, wrapped for Android with Capacitor.

**Why it exists:** big messaging apps are public, noisy and generic. A tiny community often just needs one private place for "I'm coming / I'm there / I'm heading home" and a single alert button, with no ads and full control over its own data. This repo is a template other small communities can fork and run for themselves.

## Features
- Invite-code join (code is bcrypt-hashed in the database, never sent to clients)
- Live statuses and activity feed via Supabase Realtime
- Opt-in, self-reported ETA and location sharing (no location history is stored)
- Push alerts on Android (Firebase Cloud Messaging) and web push, sent from a Supabase Edge Function
- Row Level Security: members can only see and write their own group's data
- Maintenance mode toggle for admins
- GitHub Actions to build a signed APK and deploy the Edge Function

## Stack
React 18, Vite, Capacitor 7, Supabase (Postgres, Auth, Realtime, Edge Functions), Firebase Cloud Messaging, Cloudflare Workers/Pages for hosting.

## Setup
1. `cp .env.example .env` and fill in your own values.
2. Create a Supabase project and enable **anonymous sign-ins** (Authentication → Providers).
3. In the SQL editor run, in order: `supabase/schema.sql`, `supabase/phase2.sql` (set your own invite code and meetup coordinates first), `supabase/push_notifications.sql`, then optionally `supabase/maintenance-mode.sql` (set your admin nickname first).
4. Create a Firebase project, add an Android app, and download `google-services.json` into the project root (see `google-services.json.example`; the real file is git-ignored). Store the Firebase service-account JSON as the Edge Function secret `FIREBASE_SERVICE_ACCOUNT`.
5. Set Edge Function secrets: `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`, `FIREBASE_SERVICE_ACCOUNT`, `ADMIN_NICKNAME`. See `README-PUSH-SETUP.md`.
6. `npm install && npm run dev`.
7. For the Android build, add these GitHub repository secrets: `ANDROID_KEYSTORE_BASE64`, `SUPABASE_ACCESS_TOKEN`, `SUPABASE_PROJECT_ID`. Set `server.url` in `capacitor.config.json` to your deployed site.

## Security notes
- Never commit `.env`, `google-services.json`, keystores, or any `service_role` / private VAPID / Firebase service-account key.
- The Supabase **anon** key is designed to be public **only if Row Level Security is enabled** on every table. The SQL files here do that.
- Add rate limiting or CAPTCHA before inviting untrusted users; invite codes can otherwise be brute-forced.

## Privacy defaults
Location sharing is opt-in and visible to group members only. Only the latest status is stored, never a history.

## License
MIT. See `LICENSE`.
