/**
 * TEDx Club Attendance & Registration Configuration
 *
 * 1. Run `supabase-schema.sql` in your Supabase SQL Editor.
 * 2. Paste your Supabase Project URL and Anon Key below.
 * 3. Change VOLUNTEER_PIN and ADMIN_PASSCODE before going live.
 */
window.TEDX_CONFIG = {
  // Event Branding
  EVENT_ID: "tedx-club-december-2026",
  EVENT_NAME: "TEDx Club",
  EVENT_TAGLINE: "Ideas Worth Spreading",
  EVENT_DATE: "December 2026",
  EVENT_VENUE: "Main Auditorium",

  // Supabase Connection (leave empty to test in Local/Offline Demo Mode)
  SUPABASE_URL: "",
  SUPABASE_ANON_KEY: "",

  // Background auto-sync interval in milliseconds when online
  AUTO_SYNC_INTERVAL_MS: 20000
};
