/**
 * Offline-First IndexedDB Storage & Supabase Synchronization Engine
 */
window.TedxDB = (() => {
  const DB_NAME = "tedx_club_attendance_v1";
  const DB_VERSION = 2;
  let dbInstance = null;
  let activeSyncPromise = null;

  function getConfig() {
    return window.TEDX_CONFIG || {};
  }

  function getEventId() {
    return String(getConfig().EVENT_ID || "tedx-club-december-2026").trim();
  }

  function checkinKey(attendeeId, eventId = getEventId()) {
    return `${eventId}:${attendeeId}`;
  }

  function createOperationId() {
    if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }

  function normalizeEmail(value) {
    return String(value || "").trim().toLowerCase();
  }

  function normalizeSen(value) {
    return String(value || "").trim().toLowerCase();
  }

  function normalizeStudentId(value) {
    return String(value || "").trim().toLowerCase();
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
        const oldVersion = req.oldVersion;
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
        if (oldVersion < 2 && !db.objectStoreNames.contains("checkinStates")) {
          const stateStore = db.createObjectStore("checkinStates", { keyPath: "key" });
          const legacyStore = req.transaction.objectStore("checkins");
          const legacyRequest = legacyStore.getAll();
          legacyRequest.onsuccess = () => {
            for (const checkin of legacyRequest.result || []) {
              const eventId = checkin.eventId || getEventId();
              stateStore.put({
                ...checkin,
                key: checkinKey(checkin.attendeeId, eventId),
                eventId,
                active: true,
                revision: Number.isInteger(checkin.revision) ? checkin.revision : 0,
                operationId: checkin.operationId || (checkin.synced ? null : createOperationId()),
                expectedRevision: Number.isInteger(checkin.expectedRevision) ? checkin.expectedRevision : 0,
                operationType: checkin.operationType || "CHECK_IN"
              });
            }
          };
        }
        if (oldVersion < 2) {
          const attendeeStore = req.transaction.objectStore("attendees");
          const attendeeRequest = attendeeStore.getAll();
          attendeeRequest.onsuccess = () => {
            for (const attendee of attendeeRequest.result || []) {
              if (!attendee.synced && !attendee.operationId) {
                attendee.operationId = createOperationId();
                attendeeStore.put(attendee);
              }
            }
          };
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
    if (storeName === "checkins") {
      return (await getCheckinStates()).filter((row) => row.eventId === getEventId() && row.active !== false);
    }
    return (await tx(storeName, "readonly", (s) => s.getAll())) || [];
  }

  async function getOne(storeName, key) {
    if (storeName === "checkins") return getLocalCheckin(key);
    return tx(storeName, "readonly", (s) => s.get(key));
  }

  async function putOne(storeName, value) {
    if (storeName === "checkins") return putCheckinState(value);
    return tx(storeName, "readwrite", (s) => s.put(value));
  }

  async function deleteOne(storeName, key) {
    if (storeName === "checkins") {
      return tx("checkinStates", "readwrite", (s) => s.delete(checkinKey(key)));
    }
    return tx(storeName, "readwrite", (s) => s.delete(key));
  }

  async function getCheckinStates() {
    await migrateLegacyPendingCheckinDeletions();
    return (await tx("checkinStates", "readonly", (s) => s.getAll())) || [];
  }

  let legacyDeletionMigration = null;
  async function migrateLegacyPendingCheckinDeletions() {
    if (!legacyDeletionMigration) {
      legacyDeletionMigration = (async () => {
        const legacyRow = await tx("meta", "readonly", (s) => s.get("deletedCheckinIds"));
        const ids = Array.isArray(legacyRow?.value) ? legacyRow.value : [];
        for (const attendeeId of ids) {
          const key = checkinKey(attendeeId);
          const existing = await tx("checkinStates", "readonly", (s) => s.get(key));
          if (existing) continue;
          const attendee = await tx("attendees", "readonly", (s) => s.get(attendeeId));
          await tx("checkinStates", "readwrite", (s) => s.put({
            key,
            eventId: getEventId(),
            attendeeId,
            attendeeName: attendee?.fullName || "",
            volunteerId: "unknown",
            station: "Main Gate",
            scannedAt: new Date().toISOString(),
            active: false,
            revision: 0,
            expectedRevision: 0,
            operationId: createOperationId(),
            operationType: "DELETE",
            synced: false,
            syncNote: "Migrated pending deletion"
          }));
        }
        if (legacyRow) {
          await tx("meta", "readwrite", (s) => s.delete("deletedCheckinIds"));
        }
      })();
    }
    return legacyDeletionMigration;
  }

  async function getLocalCheckin(attendeeId, eventId = getEventId()) {
    await migrateLegacyPendingCheckinDeletions();
    return tx("checkinStates", "readonly", (s) => s.get(checkinKey(attendeeId, eventId)));
  }

  async function putCheckinState(checkin) {
    const eventId = checkin.eventId || getEventId();
    return tx("checkinStates", "readwrite", (s) => s.put({
      ...checkin,
      eventId,
      key: checkinKey(checkin.attendeeId, eventId)
    }));
  }

  async function addCheckinIfEligible(checkin) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction("checkinStates", "readwrite");
      const store = transaction.objectStore("checkinStates");
      const key = checkinKey(checkin.attendeeId, checkin.eventId);
      const request = store.get(key);
      let outcome = null;
      request.onsuccess = () => {
        const previous = request.result;
        if (previous?.active) {
          outcome = { status: "DUPLICATE", existing: previous };
          return;
        }
        if (previous && !previous.synced && previous.operationType === "DELETE") {
          outcome = { status: "PENDING_DELETION", existing: previous };
          return;
        }
        const queued = {
          ...checkin,
          key,
          revision: previous?.revision || 0,
          expectedRevision: previous?.revision || 0
        };
        store.put(queued);
        outcome = { status: "VALID", checkin: queued };
      };
      transaction.oncomplete = () => resolve(outcome);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  }

  async function addAttendeeIfUnique(attendee) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction("attendees", "readwrite");
      const store = transaction.objectStore("attendees");
      const request = store.getAll();
      let outcome = null;
      request.onsuccess = () => {
        const rows = request.result || [];
        const idMatch = rows.find((row) => normalizeStudentId(row.id) === normalizeStudentId(attendee.id));
        const emailMatch = rows.find((row) => normalizeEmail(row.email) === normalizeEmail(attendee.email));
        const senMatch = attendee.studentEnrollmentNumber
          ? rows.find((row) => normalizeSen(row.studentEnrollmentNumber) === normalizeSen(attendee.studentEnrollmentNumber))
          : null;
        if (idMatch &&
            ((emailMatch && emailMatch.id !== idMatch.id) ||
             (senMatch && senMatch.id !== idMatch.id) ||
             normalizeEmail(idMatch.email) !== normalizeEmail(attendee.email) ||
             (normalizeSen(idMatch.studentEnrollmentNumber) &&
              normalizeSen(attendee.studentEnrollmentNumber) &&
              normalizeSen(idMatch.studentEnrollmentNumber) !== normalizeSen(attendee.studentEnrollmentNumber)))) {
          outcome = { status: "IDENTIFIER_CONFLICT" };
        } else if (idMatch) {
          outcome = { status: "EXISTS", attendee: idMatch };
        } else if (emailMatch && senMatch && emailMatch.id !== senMatch.id) {
          outcome = { status: "IDENTIFIER_CONFLICT" };
        } else if (emailMatch || senMatch) {
          const existing = emailMatch || senMatch;
          if (emailMatch && attendee.studentEnrollmentNumber && emailMatch.studentEnrollmentNumber &&
              normalizeSen(emailMatch.studentEnrollmentNumber) !== normalizeSen(attendee.studentEnrollmentNumber)) {
            outcome = { status: "IDENTIFIER_CONFLICT" };
          } else {
            outcome = { status: "EXISTS", attendee: existing };
          }
        } else {
          store.add(attendee);
          outcome = { status: "CREATED", attendee };
        }
      };
      transaction.oncomplete = () => resolve(outcome);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  }

  async function cacheAttendeeUniquely(attendee) {
    const localRows = await getAll("attendees");
    const emailMatch = localRows.find((row) =>
      row.id !== attendee.id && normalizeEmail(row.email) === normalizeEmail(attendee.email)
    );
    if (emailMatch &&
        normalizeSen(emailMatch.studentEnrollmentNumber) !== normalizeSen(attendee.studentEnrollmentNumber)) {
      return { status: "IDENTIFIER_CONFLICT" };
    }
    const matches = localRows.filter((row) =>
      row.id !== attendee.id &&
      (normalizeEmail(row.email) === normalizeEmail(attendee.email) ||
       (attendee.studentEnrollmentNumber &&
        normalizeSen(row.studentEnrollmentNumber) === normalizeSen(attendee.studentEnrollmentNumber)))
    );
    const uniqueMatches = [...new Map(matches.map((row) => [row.id, row])).values()];
    if (uniqueMatches.length > 1) {
      return { status: "IDENTIFIER_CONFLICT" };
    }
    if (uniqueMatches.length === 1) {
      await reconcileLocalDuplicate(uniqueMatches[0], attendee);
      return { status: "EXISTS", attendee };
    }

    const existingId = await getOne("attendees", attendee.id);
    if (existingId) {
      if (normalizeEmail(existingId.email) !== normalizeEmail(attendee.email) ||
          (normalizeSen(existingId.studentEnrollmentNumber) &&
           normalizeSen(attendee.studentEnrollmentNumber) &&
           normalizeSen(existingId.studentEnrollmentNumber) !== normalizeSen(attendee.studentEnrollmentNumber))) {
        return { status: "IDENTIFIER_CONFLICT" };
      }
      const merged = {
        ...existingId,
        ...attendee,
        studentEnrollmentNumber: attendee.studentEnrollmentNumber || existingId.studentEnrollmentNumber,
        operationId: existingId.operationId || attendee.operationId
      };
      await putOne("attendees", merged);
      return { status: "EXISTS", attendee: merged };
    }
    return addAttendeeIfUnique(attendee);
  }

  const DELETED_ATTENDEES_KEY = "deletedAttendeeIds";

  async function getDeletedIds(metaKey) {
    const stored = (await getMeta(metaKey)) || [];
    if (metaKey !== DELETED_ATTENDEES_KEY) return stored;
    const normalized = stored.map((item) => typeof item === "string"
      ? { attendeeId: item, operationId: createOperationId(), createdAt: new Date().toISOString() }
      : item);
    if (normalized.some((item, index) => item !== stored[index])) {
      await setMeta(metaKey, normalized);
    }
    return normalized;
  }

  async function addPendingDeletion(metaKey, id, operationId = createOperationId(), identity = {}) {
    const entries = await getDeletedIds(metaKey);
    if (metaKey !== DELETED_ATTENDEES_KEY) {
      entries.push(id);
      await setMeta(metaKey, [...new Set(entries)]);
      return;
    }
    if (entries.some((entry) => entry.attendeeId === id)) return;
    entries.push({
      attendeeId: id,
      operationId,
      email: normalizeEmail(identity.email),
      studentEnrollmentNumber: String(identity.studentEnrollmentNumber || "").trim(),
      createdAt: new Date().toISOString()
    });
    await setMeta(metaKey, entries);
  }

  async function removePendingDeletion(metaKey, id) {
    const entries = await getDeletedIds(metaKey);
    if (metaKey !== DELETED_ATTENDEES_KEY) {
      if (!entries.includes(id)) return;
      await setMeta(metaKey, entries.filter((item) => item !== id));
      return;
    }
    if (!entries.some((entry) => entry.attendeeId === id)) return;
    await setMeta(metaKey, entries.filter((entry) => entry.attendeeId !== id));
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

  async function supabaseRpc(name, payload) {
    const res = await supabaseFetch(`rpc/${name}`, {
      method: "POST",
      body: JSON.stringify(payload)
    });
    if (!res.ok) {
      const error = new Error(res.data?.message || res.data?.hint || `Supabase RPC ${name} failed (HTTP ${res.status})`);
      error.status = res.status;
      throw error;
    }
    return Array.isArray(res.data) ? res.data[0] : res.data;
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
      eventId: row.event_id || getEventId(),
      attendeeName: row.attendee_name || "",
      volunteerId: row.volunteer_id || "unknown",
      station: row.station || "Main Gate",
      scannedAt: row.scanned_at,
      syncedAt: row.synced_at || new Date().toISOString(),
      active: row.is_active !== false,
      revision: Number.isInteger(row.revision) ? row.revision : 0,
      operationId: row.operation_id || null,
      deletionOperationId: row.deletion_operation_id || null,
      deletedAt: row.deleted_at || null,
      operationType: row.is_active === false ? "DELETE" : "CHECK_IN",
      synced: true,
      syncNote: null
    };
  }

  async function resolveAttendeeId(id) {
    const aliases = (await getMeta("attendeeAliases")) || {};
    let resolved = id;
    const seen = new Set();
    while (aliases[resolved] && !seen.has(resolved)) {
      seen.add(resolved);
      resolved = aliases[resolved];
    }
    return resolved;
  }

  async function rememberAttendeeAlias(fromId, toId) {
    if (!fromId || !toId || fromId === toId) return;
    const aliases = (await getMeta("attendeeAliases")) || {};
    aliases[fromId] = toId;
    await setMeta("attendeeAliases", aliases);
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
    const upper = await resolveAttendeeId(q.toUpperCase());
    const byId = await getOne("attendees", upper);
    if (byId) return byId;

    const lower = normalizeEmail(q);
    const allLocal = await getAll("attendees");
    const localMatch = allLocal.find((a) =>
      normalizeEmail(a.email) === lower || normalizeSen(a.studentEnrollmentNumber) === lower
    );
    if (localMatch) return localMatch;

    if (isSupabaseConfigured() && navigator.onLine) {
      try {
        const encoded = encodeURIComponent(lower);
        const idRes = await supabaseFetch(`attendees?id=eq.${encodeURIComponent(upper)}&select=*&limit=1`);
        if (idRes.ok && Array.isArray(idRes.data) && idRes.data.length) {
          const mapped = mapRemoteAttendee(idRes.data[0]);
          const cached = await cacheAttendeeUniquely(mapped);
          return cached.attendee || null;
        }
        for (const column of ["email", "student_enrollment_number"]) {
          const res = await supabaseFetch(`attendees?${column}=ilike.${encoded}&select=*&limit=1`);
          if (res.ok && Array.isArray(res.data) && res.data.length > 0) {
            const mapped = mapRemoteAttendee(res.data[0]);
            const cached = await cacheAttendeeUniquely(mapped);
            return cached.attendee || null;
          }
        }
      } catch {
        // Offline or unreachable
      }
    }
    return null;
  }

  async function registerAttendee(payload) {
    const normalizedEmail = normalizeEmail(payload.email);
    const enrollmentNumber = String(payload.studentEnrollmentNumber || "").trim();
    const normalizedSen = normalizeSen(enrollmentNumber);
    if (!normalizedEmail) throw new Error("Email is required for registration.");

    const localAttendees = await getAll("attendees");
    const emailMatch = localAttendees.find((a) => normalizeEmail(a.email) === normalizedEmail) || null;
    const senMatch = normalizedSen
      ? localAttendees.find((a) => normalizeSen(a.studentEnrollmentNumber) === normalizedSen) || null
      : null;
    if (emailMatch && senMatch && emailMatch.id !== senMatch.id) {
      return {
        status: "IDENTIFIER_CONFLICT",
        message: "The email and enrollment number match different student records."
      };
    }
    const existingLocal = emailMatch || senMatch;
    if (existingLocal) {
      if (normalizedSen && emailMatch && normalizeSen(emailMatch.studentEnrollmentNumber) &&
          normalizeSen(emailMatch.studentEnrollmentNumber) !== normalizedSen) {
        return {
          status: "IDENTIFIER_CONFLICT",
          message: "This email is already registered with a different enrollment number."
        };
      }
      return { status: "EXISTS", attendee: existingLocal };
    }

    const requestedId = payload.id ? String(payload.id).trim() : "";
    if (requestedId) {
      const byId = await findAttendeeByEmailOrId(requestedId);
      if (byId) {
        if (normalizeEmail(byId.email) !== normalizedEmail ||
            (normalizedSen && normalizeSen(byId.studentEnrollmentNumber) &&
             normalizeSen(byId.studentEnrollmentNumber) !== normalizedSen)) {
          return {
            status: "IDENTIFIER_CONFLICT",
            message: "This student ID is already assigned to different registration details."
          };
        }
        return { status: "EXISTS", attendee: byId };
      }
    }

    const attendee = {
      id: requestedId || generateTicketId(),
      operationId: createOperationId(),
      fullName: String(payload.fullName || "").trim(),
      email: normalizedEmail,
      phone: String(payload.phone || "").trim(),
      organization: (payload.organization || "").trim(),
      departmentYear: (payload.departmentYear || "").trim(),
      studentEnrollmentNumber: enrollmentNumber,
      notes: (payload.notes || "").trim(),
      createdAt: new Date().toISOString(),
      synced: false
    };

    if (isSupabaseConfigured() && navigator.onLine) {
      let result = null;
      try {
        result = await supabaseRpc("register_attendee", {
          p_operation_id: attendee.operationId,
          p_id: attendee.id,
          p_full_name: attendee.fullName,
          p_email: attendee.email,
          p_phone: attendee.phone,
          p_organization: attendee.organization,
          p_department_year: attendee.departmentYear,
          p_student_enrollment_number: attendee.studentEnrollmentNumber,
          p_notes: attendee.notes,
          p_created_at: attendee.createdAt
        });
      } catch (error) {
        if (error.status && error.status < 500) throw error;
        attendee.synced = false;
      }
      if (result?.status === "CREATED") {
        Object.assign(attendee, mapRemoteAttendee(result.attendee));
        const localResult = await cacheAttendeeUniquely(attendee);
        if (localResult.status === "IDENTIFIER_CONFLICT") return localResult;
        return { status: "CREATED", attendee: localResult.attendee || attendee };
      }
      if (result?.status === "EXISTS") {
        const existing = mapRemoteAttendee(result.attendee);
        const localResult = await cacheAttendeeUniquely(existing);
        if (localResult.status === "IDENTIFIER_CONFLICT") return localResult;
        return { status: "EXISTS", attendee: localResult.attendee || existing };
      }
      if (result?.status === "IDENTIFIER_CONFLICT") {
        return { status: result.status, message: result.message };
      }
      if (result) {
        throw new Error(result.message || `Registration was not accepted (${result.status || "unknown response"}).`);
      }
    } else if (!isSupabaseConfigured()) {
      attendee.synced = true;
    }

    const localOutcome = await addAttendeeIfUnique(attendee);
    if (localOutcome.status === "IDENTIFIER_CONFLICT") {
      return {
        status: "IDENTIFIER_CONFLICT",
        message: "The email, enrollment number, or student ID is already assigned to different registration details."
      };
    }
    if (localOutcome.status === "EXISTS") {
      return { status: "EXISTS", attendee: localOutcome.attendee };
    }
    return { status: "CREATED", attendee: localOutcome.attendee || attendee };
  }

  async function applyCheckinOperation(checkin) {
    const result = await supabaseRpc("record_checkin", {
      p_operation_id: checkin.operationId,
      p_event_id: checkin.eventId,
      p_attendee_id: checkin.attendeeId,
      p_attendee_name: checkin.attendeeName,
      p_volunteer_id: checkin.volunteerId,
      p_station: checkin.station,
      p_scanned_at: checkin.scannedAt,
      p_expected_revision: checkin.expectedRevision
    });

    if (result.status === "OPERATION_ID_CONFLICT") {
      const error = new Error("Check-in operation ID was reused with different details.");
      error.code = "OPERATION_ID_CONFLICT";
      throw error;
    }

    const remoteCheckin = result.checkin ? mapRemoteCheckin(result.checkin) : null;
    if (result.status === "ACCEPTED") {
      await putCheckinState(remoteCheckin);
      return { status: "VALID", checkin: remoteCheckin };
    }
    if (result.status === "DUPLICATE") {
      await putCheckinState(remoteCheckin);
      return { status: "DUPLICATE", checkin: remoteCheckin };
    }
    if (result.status === "STALE") {
      if (remoteCheckin) await putCheckinState(remoteCheckin);
      return { status: "STALE", checkin: remoteCheckin, revision: result.revision };
    }
    return { status: result.status, checkin: remoteCheckin, revision: result.revision };
  }

  async function createCheckin(attendee, volunteerId, station, fromQrOnly = false) {
    const eventId = getEventId();
    const previous = await getLocalCheckin(attendee.id, eventId);
    if (previous?.active) {
      return { status: "DUPLICATE", attendee, existing: previous };
    }
    if (previous && !previous.synced && previous.operationType === "DELETE") {
      return { status: "PENDING_DELETION", attendee, existing: previous };
    }

    const checkin = {
      attendeeId: attendee.id,
      eventId,
      attendeeName: attendee.fullName,
      volunteerId: String(volunteerId || "vol-1").trim(),
      station: String(station || "Main Gate").trim(),
      scannedAt: new Date().toISOString(),
      syncedAt: null,
      active: true,
      revision: previous?.revision || 0,
      expectedRevision: previous?.revision || 0,
      operationId: createOperationId(),
      operationType: "CHECK_IN",
      synced: false,
      syncNote: null
    };

    if (isSupabaseConfigured() && navigator.onLine && attendee.synced) {
      try {
        const outcome = await applyCheckinOperation(checkin);
        if (outcome.status === "VALID") {
          return { ...outcome, attendee, fromQrOnly };
        }
        if (outcome.status === "DUPLICATE") {
          return { status: "DUPLICATE", attendee, existing: outcome.checkin };
        }
        if (outcome.status === "STALE") {
          return { status: "STALE", attendee, existing: outcome.checkin };
        }
        if (outcome.status === "NOT_FOUND") {
          return { status: "NOT_FOUND", attendeeId: attendee.id };
        }
      } catch (error) {
        if (error.code || (error.status && error.status < 500)) {
          return { status: "SYNC_ERROR", attendee, message: error.message };
        }
      }
    } else if (!isSupabaseConfigured()) {
      checkin.synced = true;
      checkin.syncedAt = checkin.scannedAt;
    }

    const localOutcome = await addCheckinIfEligible(checkin);
    if (localOutcome.status === "DUPLICATE") {
      return { status: "DUPLICATE", attendee, existing: localOutcome.existing };
    }
    if (localOutcome.status === "PENDING_DELETION") {
      return { status: "PENDING_DELETION", attendee, existing: localOutcome.existing };
    }
    return { status: "VALID", attendee, checkin: localOutcome.checkin, fromQrOnly };
  }

  async function verifyAndCheckIn(rawText, volunteerId, station = "Main Gate", options = {}) {
    const { acceptCollegeQr = true } = options;
    const parsed = parseQrPayload(rawText);
    const attendeeId = await resolveAttendeeId(parsed.id);
    if (!attendeeId) return { status: "NOT_FOUND", attendeeId: "(empty)" };

    let attendee = await getOne("attendees", attendeeId);
    if (!attendee && parsed.collegeParsed?.email) {
      attendee = await findAttendeeByEmailOrId(parsed.collegeParsed.email);
    }

    let fromQrOnly = false;
    if (!attendee && parsed.embedded) {
      const registration = await registerAttendee({
        ...parsed.embedded,
        id: attendeeId
      });
      if (registration.status === "IDENTIFIER_CONFLICT") {
        return { status: "IDENTIFIER_CONFLICT", attendeeId, message: registration.message };
      }
      attendee = registration.attendee;
      if (attendee.id !== attendeeId) {
        await rememberAttendeeAlias(attendeeId, attendee.id);
      }
      fromQrOnly = true;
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

    return createCheckin(attendee, volunteerId, station, fromQrOnly);
  }

  async function saveCollegeQrAttendeeAndCheckIn(payload, volunteerId, station = "Main Gate") {
    const id = normalizeCollegeId(payload.id, payload.rawText || payload.email || payload.fullName);
    const normalizedEmail = normalizeEmail(payload.email) || `${id.toLowerCase()}@college-qr.local`;
    const registration = await registerAttendee({
      id,
      fullName: payload.fullName,
      email: normalizedEmail,
      phone: payload.phone,
      organization: payload.organization,
      departmentYear: payload.departmentYear,
      studentEnrollmentNumber: payload.studentEnrollmentNumber,
      notes: payload.notes || "College Email QR"
    });
    if (registration.status === "IDENTIFIER_CONFLICT") {
      return { status: "IDENTIFIER_CONFLICT", message: registration.message };
    }
    return createCheckin(registration.attendee, volunteerId, station, true);
  }

  async function applyCheckinDeletion(checkin) {
    const result = await supabaseRpc("delete_checkin", {
      p_operation_id: checkin.operationId,
      p_event_id: checkin.eventId,
      p_attendee_id: checkin.attendeeId,
      p_expected_revision: checkin.expectedRevision
    });
    if (result.status === "OPERATION_ID_CONFLICT") {
      const error = new Error("Deletion operation ID was reused with different details.");
      error.code = "OPERATION_ID_CONFLICT";
      throw error;
    }

    const remoteCheckin = result.checkin ? mapRemoteCheckin(result.checkin) : null;
    if (remoteCheckin) await putCheckinState(remoteCheckin);
    if (["DELETED", "ALREADY_DELETED", "NOT_FOUND"].includes(result.status)) {
      if (remoteCheckin) await putCheckinState(remoteCheckin);
      return { ok: true, status: result.status, checkin: remoteCheckin, revision: result.revision };
    }
    if (result.status === "STALE") {
      return { ok: false, status: result.status, checkin: remoteCheckin, revision: result.revision, reason: "The check-in changed on another device. Refresh and retry the deletion." };
    }
    throw new Error(`Check-in deletion was not applied (${result.status || "unknown response"}).`);
  }

  async function deleteCheckin(attendeeId) {
    const cleanId = await resolveAttendeeId(String(attendeeId || "").trim());
    if (!cleanId) return { ok: false, reason: "Missing attendee ID" };
    let current = await getLocalCheckin(cleanId);
    if (!current && isSupabaseConfigured() && navigator.onLine) {
      await pullFromSupabase();
      current = await getLocalCheckin(cleanId);
    }
    if (!current || !current.active) {
      return { ok: false, reason: "No active check-in was found." };
    }

    const deletion = {
      ...current,
      active: false,
      operationType: "DELETE",
      operationId: createOperationId(),
      expectedRevision: current.revision || 0,
      synced: false,
      deletedAt: new Date().toISOString()
    };
    await putCheckinState(deletion);

    if (!isSupabaseConfigured()) {
      deletion.revision = (current.revision || 0) + 1;
      deletion.synced = true;
      await putCheckinState(deletion);
      return { ok: true, status: "DELETED", remoteDeleted: false };
    }
    if (!navigator.onLine) {
      return { ok: true, queued: true, status: "PENDING" };
    }
    try {
      return { ...(await applyCheckinDeletion(deletion)), remoteDeleted: true };
    } catch (error) {
      if (error.code || (error.status && error.status < 500)) {
        await putCheckinState(current);
        return { ok: false, reason: error.message };
      }
      return { ok: true, queued: true, reason: error.message };
    }
  }

  async function applyAttendeeDeletion(deletion) {
    const result = await supabaseRpc("delete_attendee", {
      p_operation_id: deletion.operationId,
      p_attendee_id: deletion.attendeeId,
      p_email: normalizeEmail(deletion.email),
      p_student_enrollment_number: deletion.studentEnrollmentNumber || ""
    });
    if (result.status === "OPERATION_ID_CONFLICT") {
      const error = new Error("Attendee deletion operation ID was reused for another attendee.");
      error.code = "OPERATION_ID_CONFLICT";
      throw error;
    }
    if (result.status === "DELETED" || result.status === "NOT_FOUND") {
      return { ok: true, status: result.status };
    }
    throw new Error(`Attendee deletion was not applied (${result.status || "unknown response"}).`);
  }

  async function deleteAttendee(attendeeId) {
    const cleanId = String(attendeeId || "").trim();
    if (!cleanId) return { ok: false, reason: "Missing attendee ID" };
    const attendee = await getOne("attendees", cleanId);
    let states = await getCheckinStates();
    if (states.some((state) => state.attendeeId === cleanId && !state.synced)) {
      if (!isSupabaseConfigured() || !navigator.onLine) {
        return { ok: false, reason: "This student has pending check-in operations. Sync them before deleting the student." };
      }
      const sync = await syncPending();
      if (!sync.ok) {
        return { ok: false, reason: sync.reason || "Pending check-in operations could not be reconciled." };
      }
      states = await getCheckinStates();
      if (states.some((state) => state.attendeeId === cleanId && !state.synced)) {
        return { ok: false, reason: "Pending check-in operations remain and were not deleted." };
      }
    }
    const deletion = {
      attendeeId: cleanId,
      operationId: createOperationId(),
      email: attendee?.email || "",
      studentEnrollmentNumber: attendee?.studentEnrollmentNumber || "",
      createdAt: new Date().toISOString()
    };
    if (isSupabaseConfigured()) {
      if (!navigator.onLine) {
        await addPendingDeletion(DELETED_ATTENDEES_KEY, cleanId, deletion.operationId, deletion);
      } else {
        try {
          await applyAttendeeDeletion(deletion);
        } catch (error) {
          if (error.code || (error.status && error.status < 500)) {
            return { ok: false, reason: error.message };
          }
          await addPendingDeletion(DELETED_ATTENDEES_KEY, cleanId, deletion.operationId, deletion);
        }
      }
    }
    await Promise.all([
      deleteOne("attendees", cleanId),
      ...states
        .filter((state) => state.attendeeId === cleanId)
        .map((state) => tx("checkinStates", "readwrite", (s) => s.delete(state.key)))
    ]);
    const queued = isSupabaseConfigured() &&
      (await getDeletedIds(DELETED_ATTENDEES_KEY)).some((op) => op.attendeeId === cleanId);
    return {
      ok: true,
      queued,
      remoteDeleted: isSupabaseConfigured() && navigator.onLine && !queued
    };
  }

  async function pullFromSupabase() {
    if (!isSupabaseConfigured() || !navigator.onLine) {
      return { ok: false, reason: "offline_or_unconfigured" };
    }

    const eventId = getEventId();
    const [attRes, chkRes] = await Promise.all([
      supabaseFetch("attendees?select=*&order=created_at.desc"),
      supabaseFetch(`checkins?event_id=eq.${encodeURIComponent(eventId)}&select=*&order=scanned_at.desc`)
    ]);

    if (!attRes.ok || !chkRes.ok) {
      const errMsg = attRes.data?.message || chkRes.data?.message || `HTTP ${attRes.status}/${chkRes.status}`;
      return { ok: false, reason: errMsg };
    }

    const localAttendees = await getAll("attendees");
    const unsyncedAttIds = new Set(localAttendees.filter((a) => !a.synced).map((a) => a.id));
    const pendingDeletedAttIds = new Set(
      (await getDeletedIds(DELETED_ATTENDEES_KEY)).map((operation) => operation.attendeeId)
    );
    const remoteAttIds = new Set((attRes.data || []).map((r) => r.id));

    for (const row of attRes.data || []) {
      if (!unsyncedAttIds.has(row.id) && !pendingDeletedAttIds.has(row.id)) {
        const cached = await cacheAttendeeUniquely(mapRemoteAttendee(row));
        if (cached.status === "IDENTIFIER_CONFLICT") {
          await recordSyncIssue({
            type: "local_registration_conflict",
            attendeeId: row.id,
            message: "Local records conflict with a unique email or enrollment number from Supabase."
          });
        }
      }
    }

    // Remove locally cached synced attendees that were deleted on the server
    for (const localAtt of localAttendees) {
      if (localAtt.synced && !remoteAttIds.has(localAtt.id)) {
        await deleteOne("attendees", localAtt.id);
      }
    }

    const localStates = (await getCheckinStates()).filter((row) => row.eventId === eventId);
    const unsyncedChkIds = new Set(localStates.filter((c) => !c.synced).map((c) => c.attendeeId));
    const remoteChkIds = new Set((chkRes.data || []).map((r) => r.attendee_id));

    for (const row of chkRes.data || []) {
      if (!unsyncedChkIds.has(row.attendee_id)) {
        await putOne("checkins", mapRemoteCheckin(row));
      }
    }

    for (const localChk of localStates) {
      if (localChk.synced && !remoteChkIds.has(localChk.attendeeId)) {
        await deleteOne("checkins", localChk.attendeeId);
      }
    }

    const now = new Date().toISOString();
    await setMeta("lastSyncAt", now);
    return {
      ok: true,
      attendeesCount: (attRes.data || []).length,
      checkinsCount: (chkRes.data || []).filter((row) => row.is_active).length,
      lastSyncAt: now
    };
  }

  async function reconcileLocalDuplicate(local, remote) {
    await rememberAttendeeAlias(local.id, remote.id);
    const localCheckin = await getLocalCheckin(local.id);
    if (localCheckin) {
      await tx("checkinStates", "readwrite", (s) => s.delete(localCheckin.key));
      if (localCheckin.active && !localCheckin.synced) {
        await putCheckinState({
          ...localCheckin,
          attendeeId: remote.id,
          attendeeName: remote.fullName,
          operationId: createOperationId(),
          expectedRevision: 0,
          revision: 0,
          operationType: "CHECK_IN",
          synced: false,
          syncNote: "Registration reconciled to existing student"
        });
      }
    }
    await deleteOne("attendees", local.id);
    await putOne("attendees", remote);
  }

  async function recordSyncIssue(issue) {
    const issues = (await getMeta("syncIssues")) || [];
    issues.push({ ...issue, occurredAt: new Date().toISOString() });
    await setMeta("syncIssues", issues.slice(-20));
  }

  async function syncRegistration(attendee) {
    const result = await supabaseRpc("register_attendee", {
      p_operation_id: attendee.operationId,
      p_id: attendee.id,
      p_full_name: attendee.fullName,
      p_email: normalizeEmail(attendee.email),
      p_phone: attendee.phone || "",
      p_organization: attendee.organization || "",
      p_department_year: attendee.departmentYear || "",
      p_student_enrollment_number: attendee.studentEnrollmentNumber || "",
      p_notes: attendee.notes || "",
      p_created_at: attendee.createdAt
    });

    if (result.status === "CREATED") {
      const cached = await cacheAttendeeUniquely({
        ...attendee,
        ...mapRemoteAttendee(result.attendee),
        operationId: attendee.operationId,
        synced: true
      });
      if (cached.status === "IDENTIFIER_CONFLICT") {
        await recordSyncIssue({
          type: "local_registration_conflict",
          attendeeId: attendee.id,
          message: "Local records conflict with a unique identifier from Supabase."
        });
        return "IDENTIFIER_CONFLICT";
      }
      return "CREATED";
    }
    if (result.status === "EXISTS") {
      const remote = mapRemoteAttendee(result.attendee);
      const cached = await cacheAttendeeUniquely({
        ...remote,
        operationId: remote.id === attendee.id ? attendee.operationId : undefined,
        synced: true
      });
      if (cached.status === "IDENTIFIER_CONFLICT") return "IDENTIFIER_CONFLICT";
      return "EXISTS";
    }
    if (result.status === "IDENTIFIER_CONFLICT") {
      await recordSyncIssue({
        type: "registration_conflict",
        attendeeId: attendee.id,
        message: result.message || "Registration identifiers belong to different student records."
      });
      return "IDENTIFIER_CONFLICT";
    }
    throw new Error(result.message || `Registration sync rejected (${result.status || "unknown response"}).`);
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
      let registrationDuplicates = 0;
      let registrationConflicts = 0;
      let staleCheckins = 0;

      // 0. Flush queued attendee deletions.
      const deletedAttendeeIds = await getDeletedIds(DELETED_ATTENDEES_KEY);
      for (const deletion of deletedAttendeeIds) {
        try {
          await applyAttendeeDeletion(deletion);
          await removePendingDeletion(DELETED_ATTENDEES_KEY, deletion.attendeeId);
        } catch (error) {
          if (error.code) {
            return { ok: false, reason: error.message, uploaded: 0 };
          }
          return {
            ok: false,
            reason: error.message || "Attendee deletion sync failed.",
            uploaded: 0
          };
        }
      }

      // 1. Registrations must exist before their queued check-ins can sync.
      const attendees = await getAll("attendees");
      for (const attendee of attendees.filter((a) => !a.synced && a.operationId)) {
        try {
          const status = await syncRegistration(attendee);
          if (status === "CREATED") uploadedAttendees += 1;
          if (status === "EXISTS") registrationDuplicates += 1;
          if (status === "IDENTIFIER_CONFLICT") registrationConflicts += 1;
        } catch (error) {
          return {
            ok: false,
            reason: error.message || "Registration sync failed.",
            uploadedAttendees,
            uploadedCheckins,
            registrationDuplicates,
            registrationConflicts
          };
        }
      }
      if (registrationConflicts > 0) {
        return {
          ok: false,
          reason: "Some queued registrations conflict with existing student identifiers. Their local records were kept; resolve the conflicts before syncing their check-ins.",
          uploadedAttendees,
          uploadedCheckins,
          registrationDuplicates,
          registrationConflicts
        };
      }

      // 2. Process durable deletion operations before any new check-ins.
      const eventId = getEventId();
      const states = await getCheckinStates();
      const pendingDeletes = states.filter((c) =>
        c.eventId === eventId && c.operationType === "DELETE" && !c.synced
      );
      for (const deletion of pendingDeletes) {
        try {
          const result = await applyCheckinDeletion(deletion);
          if (result.status === "STALE") {
            conflicts += 1;
          } else if (result.checkin) {
            await putCheckinState(result.checkin);
          } else {
            await putCheckinState({
              ...deletion,
              synced: true,
              revision: result.revision || deletion.expectedRevision,
              active: false
            });
          }
        } catch (error) {
          return {
            ok: false,
            reason: error.message || "Check-in deletion sync failed.",
            uploadedAttendees,
            uploadedCheckins
          };
        }
      }

      // 3. Push each locally queued check-in using its original operation ID.
      const pendingCheckins = (await getCheckinStates()).filter((c) =>
        c.eventId === eventId && c.active && c.operationType === "CHECK_IN" && !c.synced
      );
      for (const c of pendingCheckins) {
        try {
          const outcome = await applyCheckinOperation(c);
          if (outcome.status === "VALID") {
            uploadedCheckins += 1;
          } else if (outcome.status === "DUPLICATE") {
            conflicts += 1;
          } else if (outcome.status === "STALE") {
            staleCheckins += 1;
            if (!outcome.checkin) {
              await deleteOne("checkins", c.attendeeId);
            }
          } else if (outcome.status === "NOT_FOUND") {
            await deleteOne("checkins", c.attendeeId);
            staleCheckins += 1;
          } else {
            return { ok: false, reason: `Check-in sync rejected (${outcome.status}).` };
          }
        } catch (error) {
          return {
            ok: false,
            reason: error.message || "Check-in sync failed.",
            uploadedAttendees,
            uploadedCheckins
          };
        }
      }

      const pull = await pullFromSupabase();
      return {
        ok: pull.ok,
        reason: pull.reason || null,
        uploadedAttendees,
        uploadedCheckins,
        conflicts,
        registrationDuplicates,
        registrationConflicts,
        staleCheckins,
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

    let added = 0;
    for (const s of samples) {
      const result = await registerAttendee(s);
      if (result.status === "CREATED") added += 1;
    }
    return added;
  }

  async function importAttendees(records) {
    let added = 0;
    for (const raw of records) {
      const id = extractTicketId(raw.id || raw.ticket_id || generateTicketId());
      const fullName = String(raw.fullName || raw.full_name || raw.name || "").trim();
      const email = String(raw.email || `${id.toLowerCase()}@attendee.local`).trim().toLowerCase();
      if (!fullName) continue;
      const result = await registerAttendee({
        id,
        fullName,
        email,
        phone: String(raw.phone || "").trim(),
        organization: String(raw.organization || "").trim(),
        departmentYear: String(raw.departmentYear || raw.department_year || "").trim(),
        studentEnrollmentNumber: String(raw.studentEnrollmentNumber || raw.student_enrollment_number || "").trim(),
        notes: String(raw.notes || "").trim()
      });
      if (result.status === "CREATED") added += 1;
    }
    if (isSupabaseConfigured() && navigator.onLine) {
      await syncPending();
    }
    return added;
  }

  async function getDashboardSnapshot() {
    const [attendees, checkins, checkinStates, lastSyncAt, deletedAttendeeIds] = await Promise.all([
      getAll("attendees"),
      getAll("checkins"),
      getCheckinStates(),
      getMeta("lastSyncAt"),
      getDeletedIds(DELETED_ATTENDEES_KEY)
    ]);
    const activeEventStates = checkinStates.filter((c) => c.eventId === getEventId());
    const checkinMap = new Map(checkins.map((c) => [c.attendeeId, c]));
    const pendingCheckins = checkins.filter((c) => !c.synced).length;
    const pendingAttendees = attendees.filter((a) => !a.synced).length;
    const pendingCheckinOperations = activeEventStates.filter((c) => !c.synced).length;
    const pendingDeletions = deletedAttendeeIds.length;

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
      pendingSync: Math.max(pendingCheckins, pendingCheckinOperations) + pendingAttendees + pendingDeletions,
      pendingCheckins: pendingCheckinOperations,
      lastSyncAt,
      merged,
      volunteerStats
    };
  }

  async function clearLocalCheckinsOnly() {
    const pending = (await getCheckinStates()).some((state) => !state.synced);
    if (pending) {
      return { ok: false, reason: "Pending check-in operations must sync before local check-ins can be cleared." };
    }
    await Promise.all([
      tx("checkins", "readwrite", (s) => s.clear()),
      tx("checkinStates", "readwrite", (s) => s.clear())
    ]);
    return { ok: true };
  }

  async function clearAllLocalData() {
    const [attendees, states, deletedAttendees] = await Promise.all([
      getAll("attendees"),
      getCheckinStates(),
      getDeletedIds(DELETED_ATTENDEES_KEY)
    ]);
    if (attendees.some((attendee) => !attendee.synced) ||
        states.some((state) => !state.synced) ||
        deletedAttendees.length) {
      return {
        ok: false,
        reason: "Pending registrations, check-ins, or deletions must sync before the local cache can be cleared."
      };
    }
    await Promise.all([
      tx("attendees", "readwrite", (s) => s.clear()),
      tx("checkins", "readwrite", (s) => s.clear()),
      tx("checkinStates", "readwrite", (s) => s.clear()),
      tx("meta", "readwrite", (s) => s.clear())
    ]);
    return { ok: true };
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
