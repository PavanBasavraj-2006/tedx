# TEDx Club — Registration, Offline QR Scanner & Admin Dashboard

An offline-first Progressive Web App (PWA) for TEDx club events with **Supabase** synchronization.

## How It Works
1. **Attendee Registration & Digital QR Pass (`#register`)** — Collects attendee details (Full Name, Email, Phone, College/Organization, Department/Year, optional Student Enrollment Number (SEN), Notes), stores them in Supabase + IndexedDB, and generates a downloadable/printable QR pass (`TEDX-XXXXXX`).
2. **Volunteer QR Scanner (`#scanner`)** — Volunteers sign in with their Volunteer Name/ID, Station, and PIN. Scans QR codes via phone camera (or manual Ticket ID), verifies against the locally cached attendee list (`VALID`, `ALREADY CHECKED IN`, or `NOT FOUND`), stores attendance in IndexedDB when offline, and automatically syncs to Supabase when internet returns.
3. **Admin Dashboard (`#admin`)** — Protected by organizer passcode. Shows live attendance totals, check-ins per volunteer, searchable/filterable records, QR pass lookup, manual check-in, and CSV export.

## Quick Setup (3 Steps)

### 1. Create the Supabase Tables
1. Open your Supabase project -> **SQL Editor**.
2. Paste the contents of `supabase-schema.sql` and click **Run**.
   If tables already exist, run the updated script to add the uniqueness constraints, operation RPCs, event-scoped check-in state, and SEN column. The script stops with an error if existing normalized ID, email, or SEN duplicates need manual cleanup.
   Deleted attendee IDs, emails, and SENs are retained as database tombstones so delayed offline registrations cannot restore deleted records. If an attendee must be registered again with a deleted identifier, an organizer must explicitly resolve that tombstone in Supabase first.

### 2. Configure `config.js`
Open `config.js` and fill in:
- `EVENT_ID` (unique per event; update the `attendance_report` view's event filter in `supabase-schema.sql` if you change the default), `EVENT_NAME`, `EVENT_DATE`, `EVENT_VENUE`
- `SUPABASE_URL` and `SUPABASE_ANON_KEY` (found in Supabase **Project Settings -> API**)
- Change `VOLUNTEER_PIN` (default: `2026`) and `ADMIN_PASSCODE` (default: `admin2026`)

> Note: Leaving `SUPABASE_URL` empty runs the app in **Local Demo Mode** using browser IndexedDB so you can test everything immediately.

### 3. Run / Host Over HTTPS or Localhost
Mobile browsers require **HTTPS** (or `http://localhost`) for camera access and Service Worker offline caching.

Run locally with Node or Python:
```powershell
npx serve .
```
Or deploy the folder directly to **Netlify**, **Vercel**, **Cloudflare Pages**, or **GitHub Pages**.
