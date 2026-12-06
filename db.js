/**
 * Offline-First IndexedDB Storage & Supabase Synchronization Engine
 */
window.TedxDB = (() => {
  const DB_NAME = "tedx_club_attendance_v1";
  const DB_VERSION = 1;
  let dbInstance = null;
  let activeSyncPromise = null;

  function getConfig() {
    return window.TEDX_CONFIG || {};
  }

  function isSupabaseConfigured() {
    const cfg = getConfig();
    return Boolean(
      cfg.SUPABASE_URL &&
      cfg.SUPABASE_URL.trim().startsWith("http") &&
      cfg.SUPABASE_ANON_KEY &&
      cfg.SUPABASE_ANON_KEY.trim().length > 10
    );
  }

  function openDB() {
    if (dbInstance) return Promise.resolve(dbInstance);
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("attendees")) {
          const store = db.createObjectStore("attendees", { keyPath: "id" });
          store.createIndex("email", "email", { unique: false });
        }
        if (!db.objectStoreNames.contains("checkins")) {
          db.createObjectStore("checkins", { keyPath: "attendeeId" });
        }
        if (!db.objectStoreNames.contains("meta")) {
          db.createObjectStore("meta", { keyPath: "key" });
        }
      };
      req.onsuccess = () => {
        dbInstance = req.result;
        dbInstance.onclose = () => { dbInstance = null; };
        resolve(dbInstance);
      };
      req.onerror = () => reject(req.error);
    });
  }

  async function tx(storeName, mode, operation) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(storeName, mode);
      const store = transaction.objectStore(storeName);
      const request = operation(store);
      let resultValue;
      if (request && typeof request.onsuccess !== "undefined") {
        request.onsuccess = () => { resultValue = request.result; };
      }
      transaction.oncomplete = () => resolve(resultValue);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  }

  async function getAll(storeName) {
    return (await tx(storeName, "readonly", (s) => s.getAll())) || [];
  }

  async function getOne(storeName, key) {
    return tx(storeName, "readonly", (s) => s.get(key));
  }

  async function putOne(storeName, value) {
    return tx(storeName, "readwrite", (s) => s.put(value));
  }

  async function deleteOne(storeName, key) {
    return tx(storeName, "readwrite", (s) => s.delete(key));
  }

  const DELETED_CHECKINS_KEY = "deletedCheckinIds";
  const DELETED_ATTENDEES_KEY = "deletedAttendeeIds";

  async function getDeletedIds(metaKey) {
    return (await getMeta(metaKey)) || [];
  }

  async function addPendingDeletion(metaKey, id) {
    const ids = new Set(await getDeletedIds(metaKey));
    ids.add(id);
    await setMeta(metaKey, [...ids]);
  }

  async function removePendingDeletion(metaKey, id) {
    const ids = await getDeletedIds(metaKey);
    if (!ids.includes(id)) return;
    await setMeta(metaKey, ids.filter((item) => item !== id));
  }

  async function getDeletedCheckinIds() {
    return getDeletedIds(DELETED_CHECKINS_KEY);
  }

  async function removePendingCheckinDeletion(attendeeId) {
    return removePendingDeletion(DELETED_CHECKINS_KEY, attendeeId);
  }

  async function setMeta(key, value) {
    return putOne("meta", { key, value });
  }

  async function getMeta(key) {
    const row = await getOne("meta", key);
    return row ? row.value : null;
  }

  async function supabaseFetch(path, options = {}) {
    const cfg = getConfig();
    const base = cfg.SUPABASE_URL.replace(/\/+$/, "");
    const url = `${base}/rest/v1/${path}`;
    const headers = {
      apikey: cfg.SUPABASE_ANON_KEY,
      Authorization: `Bearer ${cfg.SUPABASE_ANON_KEY}`,
      "Content-Type": "application/json",
      ...(options.headers || {})
    };
    const fetchOpts = {
      ...options,
      headers
    };
    if (typeof AbortSignal !== "undefined" && AbortSignal.timeout && !fetchOpts.signal) {
      fetchOpts.signal = AbortSignal.timeout(10000);
    }
    const res = await fetch(url, fetchOpts);
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { ok: res.ok, status: res.status, data: json, raw: text };
  }

  function mapRemoteAttendee(row) {
    return {
      id: row.id,
      fullName: row.full_name || row.name || "",
      email: (row.email || "").toLowerCase(),
      phone: row.phone || "",
      organization: row.organization || "",
      departmentYear: row.department_year || "",
      studentEnrollmentNumber: row.student_enrollment_number || "",
      notes: row.notes || "",
      createdAt: row.created_at || new Date().toISOString(),
      synced: true
    };
  }

  function mapRemoteCheckin(row) {
    return {
      attendeeId: row.attendee_id,
      attendeeName: row.attendee_name || "",
      volunteerId: row.volunteer_id || "unknown",
      station: row.station || "Main Gate",
      scannedAt: row.scanned_at,
      syncedAt: row.synced_at || new Date().toISOString(),
      synced: true,
      syncNote: null
    };
  }

  function generateTicketId() {
    const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
    let code = "";
    const bytes = new Uint8Array(6);
    crypto.getRandomValues(bytes);
    for (let i = 0; i < bytes.length; i += 1) {
      code += alphabet[bytes[i] % alphabet.length];
    }
    return `TEDX-${code}`;
  }

  function pickField(obj, keys) {
    for (const k of keys) {
      if (obj[k] !== undefined && obj[k] !== null && String(obj[k]).trim() !== "") {
        return String(obj[k]).trim();
      }
      const lowerMatch = Object.keys(obj).find((ok) => ok.toLowerCase() === k.toLowerCase());
      if (lowerMatch && obj[lowerMatch] !== undefined && obj[lowerMatch] !== null && String(obj[lowerMatch]).trim() !== "") {
        return String(obj[lowerMatch]).trim();
      }
    }
    return "";
  }

  function normalizeCollegeId(rawId, fallbackSeed = "") {
    const clean = String(rawId || "")
      .trim()
      .toUpperCase()
      .replace(/\s+/g, "-")
      .replace(/[^A-Z0-9\-_@.]/g, "");
    if (clean && clean.length <= 48) return clean;
    // Hash long URLs/tokens into a deterministic short ID so repeat scans match!
    const src = String(fallbackSeed || rawId || Date.now());
    let hash = 2166136261;
    for (let i = 0; i < src.length; i += 1) {
      hash ^= src.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return `CLG-${(hash >>> 0).toString(36).toUpperCase()}`;
  }

  function parseObjectFields(obj, rawText) {
    const rawId = pickField(obj, [
      "id", "ticketId", "ticket_id", "attendeeId", "attendee_id",
      "usn", "rollNo", "roll_no", "roll", "regNo", "reg_no", "studentId", "student_id", "code"
    ]);
    const fullName = pickField(obj, [
      "n", "fullName", "full_name", "name", "studentName", "student_name"
    ]);
    const email = pickField(obj, ["e", "email", "mail", "emailId", "email_id"]).toLowerCase();
    const phone = pickField(obj, ["p", "phone", "mobile", "contact", "ph"]);
    const organization = pickField(obj, ["o", "organization", "org", "college", "clg", "institute"]);
    const departmentYear = pickField(obj, ["d", "departmentYear", "department_year", "dept", "department", "branch", "course", "year", "sem"]);
    const studentEnrollmentNumber = pickField(obj, [
      "sen", "studentEnrollmentNumber", "student_enrollment_number",
      "enrollmentNumber", "enrollment_number", "enrollmentNo", "enrollment_no", "usn"
    ]);
    const notes = pickField(obj, ["nt", "notes", "note"]);
    const id = rawId
      ? normalizeCollegeId(rawId, rawText)
      : email
        ? normalizeCollegeId(email.split("@")[0], email)
        : normalizeCollegeId("", rawText);

    return {
      id,
      fullName,
      email,
      phone,
      organization,
      departmentYear,
      studentEnrollmentNumber,
      notes,
      isTedxPass: Boolean(obj.v === 1 && obj.id && obj.n)
    };
  }

  function parseQrPayload(rawText) {
    const trimmed = String(rawText || "").trim();
    if (!trimmed) return { id: "", embedded: null, collegeParsed: null, rawText: "" };

    // 1. JSON payload (TEDx pass or college JSON QR)
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object") {
          const fields = parseObjectFields(parsed, trimmed);
          const embedded = fields.fullName
            ? {
                id: fields.id,
                fullName: fields.fullName,
                email: fields.email || `${fields.id.toLowerCase()}@qr-offline.local`,
                phone: fields.phone,
                organization: fields.organization,
                departmentYear: fields.departmentYear,
                studentEnrollmentNumber: fields.studentEnrollmentNumber,
                notes: fields.notes || (fields.isTedxPass ? "" : `College Email QR`),
                createdAt: parsed.ts || new Date().toISOString(),
                synced: !isSupabaseConfigured()
              }
            : null;
          return {
            id: fields.id,
            embedded,
            collegeParsed: fields,
            rawText: trimmed
          };
        }
      } catch {
        // Fall through to text/URL parsers
      }
    }

    // 2. URL payload (e.g. https://college.edu/pass?id=1RV23CS045&name=Aarav)
    if (/^https?:\/\//i.test(trimmed)) {
      try {
        const url = new URL(trimmed);
        const paramsObj = {};
        url.searchParams.forEach((v, k) => { paramsObj[k] = v; });
        const fields = parseObjectFields(paramsObj, trimmed);
        if (!pickField(paramsObj, ["id", "usn", "rollNo", "roll", "regNo", "studentId", "code"])) {
          const lastSeg = url.pathname.split("/").filter(Boolean).pop();
          fields.id = lastSeg && lastSeg.length <= 32
            ? normalizeCollegeId(lastSeg, trimmed)
            : normalizeCollegeId("", trimmed);
        }
        const embedded = fields.fullName
          ? {
              id: fields.id,
              fullName: fields.fullName,
              email: fields.email || `${fields.id.toLowerCase()}@college-qr.local`,
              phone: fields.phone,
              organization: fields.organization,
              departmentYear: fields.departmentYear,
              studentEnrollmentNumber: fields.studentEnrollmentNumber,
              notes: fields.notes || `College Email QR`,
              createdAt: new Date().toISOString(),
              synced: !isSupabaseConfigured()
            }
          : null;
        return { id: fields.id, embedded, collegeParsed: fields, rawText: trimmed };
      } catch {
        // Fall through
      }
    }

    // 3. Key-value lines (e.g. "Name: Aarav\nUSN: 1RV23CS045\nEmail: ...")
    if (/[:=]/.test(trimmed) && (/[\n;]/.test(trimmed) || /(name|usn|roll|id|email|phone|dept)/i.test(trimmed))) {
      const kvObj = {};
      const lines = trimmed.split(/[\r\n;]+/);
      for (const line of lines) {
        const match = line.match(/^\s*([a-zA-Z0-9_ ]+?)\s*[:=]\s*(.+?)\s*$/);
        if (match) kvObj[match[1].replace(/\s+/g, "_")] = match[2];
      }
      if (Object.keys(kvObj).length > 0) {
        const fields = parseObjectFields(kvObj, trimmed);
        const embedded = fields.fullName
          ? {
              id: fields.id,
              fullName: fields.fullName,
              email: fields.email || `${fields.id.toLowerCase()}@college-qr.local`,
              phone: fields.phone,
              organization: fields.organization,
              departmentYear: fields.departmentYear,
              studentEnrollmentNumber: fields.studentEnrollmentNumber,
              notes: fields.notes || `College Email QR`,
              createdAt: new Date().toISOString(),
              synced: !isSupabaseConfigured()
            }
          : null;
        return { id: fields.id, embedded, collegeParsed: fields, rawText: trimmed };
      }
    }

    // 4. Delimited string (e.g. "1RV23CS045 | Aarav Sharma | CSE | aarav@college.edu")
    if (trimmed.includes("|") || (trimmed.includes(",") && trimmed.split(",").length >= 2)) {
      const sep = trimmed.includes("|") ? "|" : ",";
      const parts = trimmed.split(sep).map((p) => p.trim()).filter(Boolean);
      if (parts.length >= 2) {
        let email = "";
        let phone = "";
        let id = "";
        let fullName = "";
        const extras = [];
        for (const p of parts) {
          if (!email && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(p)) email = p.toLowerCase();
          else if (!phone && /^[+\d][\d\s\-()]{6,18}$/.test(p) && /\d{7}/.test(p)) phone = p;
          else if (!id && /^[A-Za-z0-9\-_]{4,24}$/.test(p) && /\d/.test(p)) id = normalizeCollegeId(p, trimmed);
          else if (!fullName && /[a-zA-Z]{2,}/.test(p)) fullName = p;
          else extras.push(p);
        }
        if (!id) id = normalizeCollegeId(parts[0], trimmed);
        const fields = {
          id,
          fullName,
          email,
          phone,
          organization: "",
          departmentYear: extras.join(" - "),
          studentEnrollmentNumber: "",
          notes: "College Email QR",
          isTedxPass: false
        };
        const embedded = fullName
          ? {
              id: fields.id,
              fullName: fields.fullName,
              email: fields.email || `${fields.id.toLowerCase()}@college-qr.local`,
              phone: fields.phone,
              organization: "",
              departmentYear: fields.departmentYear,
              studentEnrollmentNumber: fields.studentEnrollmentNumber,
              notes: "College Email QR",
              createdAt: new Date().toISOString(),
              synced: !isSupabaseConfigured()
            }
          : null;
        return { id: fields.id, embedded, collegeParsed: fields, rawText: trimmed };
      }
    }

    // 5. Plain ID, Roll Number, or Email
    const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(trimmed);
    const plainId = isEmail
      ? normalizeCollegeId(trimmed.split("@")[0], trimmed)
      : normalizeCollegeId(trimmed, trimmed);

    return {
      id: plainId,
      embedded: null,
      collegeParsed: {
        id: plainId,
        fullName: "",
        email: isEmail ? trimmed.toLowerCase() : "",
        phone: "",
        organization: "",
        departmentYear: "",
        studentEnrollmentNumber: "",
        notes: `College Email QR (${trimmed.slice(0, 60)})`,
        isTedxPass: false
      },
      rawText: trimmed
    };
  }

  function extractTicketId(rawText) {
    return parseQrPayload(rawText).id;
  }

  async function findAttendeeByEmailOrId(query) {
    const q = String(query || "").trim();
    if (!q) return null;
    const upper = q.toUpperCase();
    const byId = await getOne("attendees", upper);
    if (byId) return byId;

    const lower = q.toLowerCase();
    const allLocal = await getAll("attendees");
    const localMatch = allLocal.find((a) => (a.email || "").toLowerCase() === lower);
    if (localMatch) return localMatch;

    if (isSupabaseConfigured() && navigator.onLine) {
      try {
        const encoded = encodeURIComponent(lower);
        const res = await supabaseFetch(`attendees?email=ilike.${encoded}&select=*&limit=1`);
        if (res.ok && Array.isArray(res.data) && res.data.length > 0) {
          const mapped = mapRemoteAttendee(res.data[0]);
          await putOne("attendees", mapped);
          return mapped;
        }
      } catch {
        // Offline or unreachable
      }
    }
    return null;
  }

  async function registerAttendee(payload) {
    const normalizedEmail = payload.email.trim().toLowerCase();
    const existing = await findAttendeeByEmailOrId(normalizedEmail);
    if (existing) {
      return { status: "EXISTS", attendee: existing };
    }

    const attendee = {
      id: generateTicketId(),
      fullName: payload.fullName.trim(),
      email: normalizedEmail,
      phone: payload.phone.trim(),
      organization: (payload.organization || "").trim(),
      departmentYear: (payload.departmentYear || "").trim(),
      studentEnrollmentNumber: (payload.studentEnrollmentNumber || "").trim(),
      notes: (payload.notes || "").trim(),
      createdAt: new Date().toISOString(),
      synced: false
    };

    if (isSupabaseConfigured() && navigator.onLine) {
      try {
        const res = await supabaseFetch("attendees", {
          method: "POST",
          headers: { Prefer: "return=representation" },
          body: JSON.stringify({
            id: attendee.id,
            full_name: attendee.fullName,
            email: attendee.email,
            phone: attendee.phone,
            organization: attendee.organization,
            department_year: attendee.departmentYear,
            student_enrollment_number: attendee.studentEnrollmentNumber,
            notes: attendee.notes,
            created_at: attendee.createdAt
          })
        });
        if (res.ok) {
          attendee.synced = true;
        } else if (res.status === 409) {
          // Email registered remotely just before us
          const remote = await findAttendeeByEmailOrId(normalizedEmail);
          if (remote) return { status: "EXISTS", attendee: remote };
        }
      } catch {
        // Keep synced: false for background sync
      }
    } else if (!isSupabaseConfigured()) {
      attendee.synced = true; // Local-only mode doesn't need remote upload
    }

    await putOne("attendees", attendee);
    return { status: "CREATED", attendee };
  }

  async function verifyAndCheckIn(rawText, volunteerId, station = "Main Gate", options = {}) {
    const { acceptCollegeQr = true } = options;
    const parsed = parseQrPayload(rawText);
    const attendeeId = parsed.id;
    if (!attendeeId) {
      return { status: "NOT_FOUND", attendeeId: "(empty)" };
    }

    let attendee = await getOne("attendees", attendeeId);
    if (!attendee && parsed.collegeParsed?.email) {
      attendee = await findAttendeeByEmailOrId(parsed.collegeParsed.email);
    }

    let fromQrOnly = false;
    if (!attendee && parsed.embedded) {
      // Details were embedded inside the QR code; cache locally for offline check-in & later sync
      attendee = parsed.embedded;
      fromQrOnly = true;
      await putOne("attendees", attendee);
    }

    if (!attendee) {
      if (acceptCollegeQr && parsed.collegeParsed) {
        return {
          status: "NEEDS_COLLEGE_DETAILS",
          attendeeId,
          collegeParsed: parsed.collegeParsed,
          rawText: parsed.rawText
        };
      }
      return { status: "NOT_FOUND", attendeeId };
    }

    const existing = await getOne("checkins", attendee.id);
    if (existing) {
      return { status: "DUPLICATE", attendee, existing };
    }

    const checkin = {
      attendeeId: attendee.id,
      attendeeName: attendee.fullName,
      volunteerId: (volunteerId || "vol-1").trim(),
      station: (station || "Main Gate").trim(),
      scannedAt: new Date().toISOString(),
      syncedAt: null,
      synced: !isSupabaseConfigured(),
      syncNote: null
    };

    await removePendingCheckinDeletion(attendee.id);
    await putOne("checkins", checkin);

    // Fire-and-forget automatic sync if online & Supabase configured
    if (isSupabaseConfigured() && navigator.onLine) {
      syncPending().catch(() => {});
    }

    return { status: "VALID", attendee, checkin, fromQrOnly };
  }

  async function saveCollegeQrAttendeeAndCheckIn(payload, volunteerId, station = "Main Gate") {
    const id = normalizeCollegeId(payload.id, payload.rawText || payload.email || payload.fullName);
    const existingAtt = await getOne("attendees", id);
    const normalizedEmail = (payload.email || "").trim().toLowerCase() || `${id.toLowerCase()}@college-qr.local`;

    const attendee = existingAtt || {
      id,
      fullName: payload.fullName.trim(),
      email: normalizedEmail,
      phone: (payload.phone || "").trim(),
      organization: (payload.organization || "").trim(),
      departmentYear: (payload.departmentYear || "").trim(),
      studentEnrollmentNumber: (payload.studentEnrollmentNumber || "").trim(),
      notes: (payload.notes || "College Email QR").trim(),
      createdAt: new Date().toISOString(),
      synced: !isSupabaseConfigured()
    };

    if (!existingAtt) {
      await putOne("attendees", attendee);
    }

    const existingCheckin = await getOne("checkins", attendee.id);
    if (existingCheckin) {
      return { status: "DUPLICATE", attendee, existing: existingCheckin };
    }

    const checkin = {
      attendeeId: attendee.id,
      attendeeName: attendee.fullName,
      volunteerId: (volunteerId || "vol-1").trim(),
      station: (station || "Main Gate").trim(),
      scannedAt: new Date().toISOString(),
      syncedAt: null,
      synced: !isSupabaseConfigured(),
      syncNote: null
    };

    await removePendingCheckinDeletion(attendee.id);
    await putOne("checkins", checkin);

    if (isSupabaseConfigured() && navigator.onLine) {
      syncPending().catch(() => {});
    }

    return { status: "VALID", attendee, checkin, fromCollegeQr: true };
  }

  async function syncRemoteDeletion(metaKey, id, queryPath) {
    if (!isSupabaseConfigured()) {
      return { ok: true, remoteDeleted: false };
    }
    if (!navigator.onLine) {
      await addPendingDeletion(metaKey, id);
      return { ok: true, remoteDeleted: false, queued: true };
    }
    try {
      const res = await supabaseFetch(queryPath, {
        method: "DELETE",
        headers: { Prefer: "return=representation" }
      });
      if (res.ok) {
        await removePendingDeletion(metaKey, id);
        return { ok: true, remoteDeleted: true };
      }
      await addPendingDeletion(metaKey, id);
      return { ok: false, reason: res.data?.message || `Remote delete failed (HTTP ${res.status})`, queued: true };
    } catch {
      await addPendingDeletion(metaKey, id);
      return { ok: true, remoteDeleted: false, queued: true };
    }
  }

  async function deleteCheckin(attendeeId) {
    const cleanId = String(attendeeId || "").trim();
    if (!cleanId) return { ok: false, reason: "Missing attendee ID" };
    await deleteOne("checkins", cleanId);
    return syncRemoteDeletion(DELETED_CHECKINS_KEY, cleanId, `checkins?attendee_id=eq.${encodeURIComponent(cleanId)}`);
  }

  async function deleteAttendee(attendeeId) {
    const cleanId = String(attendeeId || "").trim();
    if (!cleanId) return { ok: false, reason: "Missing attendee ID" };
    await Promise.all([
      deleteOne("attendees", cleanId),
      deleteOne("checkins", cleanId),
      removePendingDeletion(DELETED_CHECKINS_KEY, cleanId)
    ]);
    return syncRemoteDeletion(DELETED_ATTENDEES_KEY, cleanId, `attendees?id=eq.${encodeURIComponent(cleanId)}`);
  }

  async function pullFromSupabase() {
    if (!isSupabaseConfigured() || !navigator.onLine) {
      return { ok: false, reason: "offline_or_unconfigured" };
    }

    const [attRes, chkRes] = await Promise.all([
      supabaseFetch("attendees?select=*&order=created_at.desc"),
      supabaseFetch("checkins?select=*&order=scanned_at.desc")
    ]);

    if (!attRes.ok || !chkRes.ok) {
      const errMsg = attRes.data?.message || chkRes.data?.message || `HTTP ${attRes.status}/${chkRes.status}`;
      return { ok: false, reason: errMsg };
    }

    const localAttendees = await getAll("attendees");
    const unsyncedAttIds = new Set(localAttendees.filter((a) => !a.synced).map((a) => a.id));
    const pendingDeletedAttIds = new Set(await getDeletedIds(DELETED_ATTENDEES_KEY));
    const remoteAttIds = new Set((attRes.data || []).map((r) => r.id));

    for (const row of attRes.data || []) {
      if (!unsyncedAttIds.has(row.id) && !pendingDeletedAttIds.has(row.id)) {
        await putOne("attendees", mapRemoteAttendee(row));
      }
    }

    // Remove locally cached synced attendees that were deleted on the server
    for (const localAtt of localAttendees) {
      if (localAtt.synced && !remoteAttIds.has(localAtt.id)) {
        await deleteOne("attendees", localAtt.id);
      }
    }

    const localCheckins = await getAll("checkins");
    const unsyncedChkIds = new Set(localCheckins.filter((c) => !c.synced).map((c) => c.attendeeId));
    const pendingDeletions = new Set(await getDeletedCheckinIds());
    const remoteChkIds = new Set((chkRes.data || []).map((r) => r.attendee_id));

    for (const row of chkRes.data || []) {
      if (!unsyncedChkIds.has(row.attendee_id) && !pendingDeletions.has(row.attendee_id)) {
        await putOne("checkins", mapRemoteCheckin(row));
      }
    }

    // Remove locally cached synced check-ins that were deleted on the server
    for (const localChk of localCheckins) {
      if (localChk.synced && !remoteChkIds.has(localChk.attendeeId)) {
        await deleteOne("checkins", localChk.attendeeId);
      }
    }

    const now = new Date().toISOString();
    await setMeta("lastSyncAt", now);
    return {
      ok: true,
      attendeesCount: (attRes.data || []).length,
      checkinsCount: (chkRes.data || []).length,
      lastSyncAt: now
    };
  }

  async function syncPending() {
    if (activeSyncPromise) return activeSyncPromise;

    activeSyncPromise = (async () => {
      if (!isSupabaseConfigured()) {
        return { ok: false, reason: "Supabase is not configured in config.js", uploaded: 0 };
      }
      if (!navigator.onLine) {
        return { ok: false, reason: "Device is offline", uploaded: 0 };
      }

      let uploadedAttendees = 0;
      let uploadedCheckins = 0;
      let conflicts = 0;

      // 0. Flush any pending deletions (attendees first, then check-ins)
      const deletedAttendeeIds = await getDeletedIds(DELETED_ATTENDEES_KEY);
      for (const delAttId of deletedAttendeeIds) {
        try {
          const res = await supabaseFetch(`attendees?id=eq.${encodeURIComponent(delAttId)}`, {
            method: "DELETE",
            headers: { Prefer: "return=representation" }
          });
          if (res.ok) {
            await removePendingDeletion(DELETED_ATTENDEES_KEY, delAttId);
          } else {
            return { ok: false, reason: res.data?.message || `Attendee delete sync failed (HTTP ${res.status})`, uploaded: 0 };
          }
        } catch {
          return { ok: false, reason: "Network interrupted during attendee deletion sync", uploaded: 0 };
        }
      }

      const deletedIds = await getDeletedCheckinIds();
      for (const delId of deletedIds) {
        try {
          const res = await supabaseFetch(`checkins?attendee_id=eq.${encodeURIComponent(delId)}`, {
            method: "DELETE",
            headers: { Prefer: "return=representation" }
          });
          if (res.ok) {
            await removePendingCheckinDeletion(delId);
          } else {
            return { ok: false, reason: res.data?.message || `Delete sync failed (HTTP ${res.status})`, uploaded: 0 };
          }
        } catch {
          return { ok: false, reason: "Network interrupted during deletion sync", uploaded: 0 };
        }
      }

      // 1. Push any offline-created or QR-captured attendee registrations
      const attendees = await getAll("attendees");
      const pendingAttendees = attendees.filter((a) => !a.synced);
      for (const a of pendingAttendees) {
        try {
          const res = await supabaseFetch("attendees?on_conflict=id", {
            method: "POST",
            headers: { Prefer: "resolution=ignore-duplicates,return=representation" },
            body: JSON.stringify({
              id: a.id,
              full_name: a.fullName,
              email: a.email,
              phone: a.phone,
              organization: a.organization,
              department_year: a.departmentYear,
              student_enrollment_number: a.studentEnrollmentNumber || "",
              notes: a.notes,
              created_at: a.createdAt
            })
          });
          if (res.ok || res.status === 409) {
            a.synced = true;
            await putOne("attendees", a);
            if (res.ok) uploadedAttendees += 1;
          }
        } catch {
          return { ok: false, reason: "Network interrupted during attendee sync", uploaded: uploadedAttendees + uploadedCheckins };
        }
      }

      // 2. Push any offline check-ins
      const checkins = await getAll("checkins");
      const pendingCheckins = checkins.filter((c) => !c.synced);
      for (const c of pendingCheckins) {
        try {
          const res = await supabaseFetch("checkins", {
            method: "POST",
            headers: { Prefer: "return=representation" },
            body: JSON.stringify({
              attendee_id: c.attendeeId,
              attendee_name: c.attendeeName,
              volunteer_id: c.volunteerId,
              station: c.station || "Main Gate",
              scanned_at: c.scannedAt
            })
          });
          if (res.ok) {
            c.synced = true;
            c.syncedAt = new Date().toISOString();
            c.syncNote = null;
            await putOne("checkins", c);
            uploadedCheckins += 1;
          } else if (res.status === 409) {
            // Another volunteer already checked in and synced this attendee
            c.synced = true;
            c.syncedAt = new Date().toISOString();
            c.syncNote = "Already synced by another volunteer";
            await putOne("checkins", c);
            conflicts += 1;
          } else {
            return {
              ok: false,
              reason: res.data?.message || `Sync failed (HTTP ${res.status})`,
              uploaded: uploadedAttendees + uploadedCheckins
            };
          }
        } catch {
          return { ok: false, reason: "Network interrupted during check-in sync", uploaded: uploadedAttendees + uploadedCheckins };
        }
      }

      // 3. Pull latest attendees and check-ins from Supabase
      const pull = await pullFromSupabase();
      return {
        ok: pull.ok,
        reason: pull.reason || null,
        uploadedAttendees,
        uploadedCheckins,
        conflicts,
        lastSyncAt: pull.lastSyncAt || null
      };
    })();

    try {
      return await activeSyncPromise;
    } finally {
      activeSyncPromise = null;
    }
  }

  async function seedSampleAttendees() {
    const samples = [
      { id: "TEDX01", fullName: "Aarav Sharma", email: "aarav.sharma@example.edu", phone: "+91 98765 00001", organization: "Campus Tech Club", departmentYear: "CSE - 3rd Year", notes: "Speaker guest" },
      { id: "TEDX02", fullName: "Diya Nair", email: "diya.nair@example.edu", phone: "+91 98765 00002", organization: "Design Society", departmentYear: "ECE - 2nd Year", notes: "" },
      { id: "TEDX03", fullName: "Rohan Verma", email: "rohan.verma@example.edu", phone: "+91 98765 00003", organization: "AI Lab", departmentYear: "AI & ML - 4th Year", notes: "Veg lunch" },
      { id: "TEDX04", fullName: "Meera Kulkarni", email: "meera.k@example.edu", phone: "+91 98765 00004", organization: "Robotics Wing", departmentYear: "ME - 3rd Year", notes: "" },
      { id: "TEDX05", fullName: "Kabir Patel", email: "kabir.patel@example.edu", phone: "+91 98765 00005", organization: "Debate Union", departmentYear: "BBA - 2nd Year", notes: "Front row" }
    ];

    const syncedFlag = !isSupabaseConfigured();
    for (const s of samples) {
      const existing = await getOne("attendees", s.id);
      if (!existing) {
        await putOne("attendees", {
          ...s,
          createdAt: new Date().toISOString(),
          synced: syncedFlag
        });
      }
    }
    if (isSupabaseConfigured() && navigator.onLine) {
      await syncPending();
    }
    return samples.length;
  }

  async function importAttendees(records) {
    let added = 0;
    const syncedFlag = !isSupabaseConfigured();
    for (const raw of records) {
      const id = extractTicketId(raw.id || raw.ticket_id || generateTicketId());
      const fullName = String(raw.fullName || raw.full_name || raw.name || "").trim();
      const email = String(raw.email || `${id.toLowerCase()}@attendee.local`).trim().toLowerCase();
      if (!fullName) continue;
      await putOne("attendees", {
        id,
        fullName,
        email,
        phone: String(raw.phone || "").trim(),
        organization: String(raw.organization || "").trim(),
        departmentYear: String(raw.departmentYear || raw.department_year || "").trim(),
        studentEnrollmentNumber: String(raw.studentEnrollmentNumber || raw.student_enrollment_number || "").trim(),
        notes: String(raw.notes || "").trim(),
        createdAt: raw.createdAt || raw.created_at || new Date().toISOString(),
        synced: syncedFlag
      });
      added += 1;
    }
    if (isSupabaseConfigured() && navigator.onLine) {
      await syncPending();
    }
    return added;
  }

  async function getDashboardSnapshot() {
    const [attendees, checkins, lastSyncAt, deletedCheckinIds, deletedAttendeeIds] = await Promise.all([
      getAll("attendees"),
      getAll("checkins"),
      getMeta("lastSyncAt"),
      getDeletedCheckinIds(),
      getDeletedIds(DELETED_ATTENDEES_KEY)
    ]);
    const checkinMap = new Map(checkins.map((c) => [c.attendeeId, c]));
    const pendingCheckins = checkins.filter((c) => !c.synced).length;
    const pendingAttendees = attendees.filter((a) => !a.synced).length;
    const pendingDeletions = deletedCheckinIds.length + deletedAttendeeIds.length;

    const merged = attendees
      .map((a) => {
        const c = checkinMap.get(a.id) || null;
        return {
          ...a,
          checkedIn: Boolean(c),
          checkin: c
        };
      })
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    const volunteerStats = {};
    for (const c of checkins) {
      volunteerStats[c.volunteerId] = (volunteerStats[c.volunteerId] || 0) + 1;
    }

    return {
      totalRegistered: attendees.length,
      totalCheckedIn: checkins.length,
      pendingSync: pendingCheckins + pendingAttendees + pendingDeletions,
      pendingCheckins: pendingCheckins + deletedCheckinIds.length,
      lastSyncAt,
      merged,
      volunteerStats
    };
  }

  async function clearLocalCheckinsOnly() {
    await tx("checkins", "readwrite", (s) => s.clear());
  }

  async function clearAllLocalData() {
    await Promise.all([
      tx("attendees", "readwrite", (s) => s.clear()),
      tx("checkins", "readwrite", (s) => s.clear()),
      tx("meta", "readwrite", (s) => s.clear())
    ]);
  }

  return {
    openDB,
    getAll,
    getOne,
    setMeta,
    getMeta,
    isSupabaseConfigured,
    registerAttendee,
    findAttendeeByEmailOrId,
    verifyAndCheckIn,
    saveCollegeQrAttendeeAndCheckIn,
    deleteCheckin,
    deleteAttendee,
    pullFromSupabase,
    syncPending,
    seedSampleAttendees,
    importAttendees,
    getDashboardSnapshot,
    clearLocalCheckinsOnly,
    clearAllLocalData
  };
})();
