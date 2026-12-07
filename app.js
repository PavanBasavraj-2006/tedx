(() => {
  const cfg = window.TEDX_CONFIG || {};
  const DB = window.TedxDB;

  // ---------- Accessible Validation & ARIA Sync (Modern Web Guidance) ----------
  const announcer = document.createElement("div");
  announcer.setAttribute("aria-live", "polite");
  announcer.classList.add("visually-hidden");
  document.body.append(announcer);

  let announceTimer = null;
  let announcedField = null;
  const flagged = new WeakSet();
  const announced = new WeakSet();
  const supportsUserInvalid = typeof CSS !== "undefined" && CSS.supports("selector(:user-invalid)");
  const dirtyFallback = new WeakMap();

  function spokenText(node) {
    const copy = node.cloneNode(true);
    copy.querySelectorAll('[aria-hidden="true"]').forEach((n) => n.remove());
    copy.querySelectorAll('[role="img"][aria-label]').forEach((n) => {
      n.replaceWith(`${n.getAttribute("aria-label")}: `);
    });
    return copy.textContent.replace(/\s+/g, " ").trim();
  }

  function linkError(el, shown) {
    const errorId = el.dataset.error;
    if (!errorId) return;
    const ids = (el.getAttribute("aria-describedby") || "")
      .split(/\s+/)
      .filter((id) => id && id !== errorId);
    if (shown) ids.push(errorId);
    if (ids.length) el.setAttribute("aria-describedby", ids.join(" "));
    else el.removeAttribute("aria-describedby");
  }

  function announceError(el) {
    const error = document.getElementById(el.dataset.error);
    if (!error) return;
    const label = el.labels?.[0] ? `${spokenText(el.labels[0])}: ` : "";
    clearTimeout(announceTimer);
    announcer.textContent = "";
    announcedField = el;
    announceTimer = setTimeout(() => {
      announcer.textContent = label + spokenText(error);
    }, 500);
  }

  function isFieldUserInvalid(el) {
    if (supportsUserInvalid) return el.matches(":user-invalid");
    return el.classList.contains("user-invalid-fallback");
  }

  function syncAria(el, shouldAnnounce = false) {
    if (!el.matches?.("input, select, textarea")) return;
    const invalid = isFieldUserInvalid(el);
    if (invalid) {
      if (shouldAnnounce && !announced.has(el)) {
        announceError(el);
        announced.add(el);
      }
      el.setAttribute("aria-invalid", "true");
      linkError(el, true);
      flagged.add(el);
    } else if (flagged.has(el) || el.getAttribute("aria-invalid") !== "true") {
      el.setAttribute("aria-invalid", "false");
      linkError(el, false);
      flagged.delete(el);
      announced.delete(el);
      if (announcedField === el) {
        clearTimeout(announceTimer);
        announcer.textContent = "";
      }
    }
  }

  function initValidationHelpers() {
    document.querySelectorAll("input, select, textarea").forEach((el) => {
      el.setAttribute("aria-invalid", "false");
    });

    if (!supportsUserInvalid) {
      const updateFallback = (input) => {
        const valid = input.validity.valid;
        input.classList.toggle("user-invalid-fallback", !valid);
        input.classList.toggle("user-valid-fallback", valid);
      };
      document.addEventListener("invalid", (e) => {
        if (!e.target.checkValidity) return;
        dirtyFallback.set(e.target, { touched: true, blurred: true });
        updateFallback(e.target);
      }, true);
      document.addEventListener("input", (e) => {
        const state = dirtyFallback.get(e.target) || { touched: false, blurred: false };
        state.touched = true;
        dirtyFallback.set(e.target, state);
        if (state.blurred && e.target.checkValidity) updateFallback(e.target);
      });
      document.addEventListener("blur", (e) => {
        if (!e.target.checkValidity) return;
        const state = dirtyFallback.get(e.target) || { touched: false, blurred: false };
        state.blurred = true;
        dirtyFallback.set(e.target, state);
        if (state.touched) updateFallback(e.target);
      }, true);
    }

    document.addEventListener("blur", (e) => syncAria(e.target, true), true);
    document.addEventListener("input", (e) => {
      if (e.target.hasAttribute("aria-invalid")) syncAria(e.target, false);
    });
    document.addEventListener("change", (e) => syncAria(e.target, true), true);
    document.addEventListener("invalid", (e) => {
      announced.add(e.target);
      syncAria(e.target, false);
    }, true);
    document.addEventListener("reset", (e) => {
      setTimeout(() => {
        [...e.target.elements].forEach((el) => {
          dirtyFallback.delete(el);
          el.classList?.remove("user-invalid-fallback", "user-valid-fallback");
          syncAria(el, false);
        });
      });
    }, true);
  }

  // ---------- Dialog Helpers ----------
  let pendingConfirmAction = null;

  function openConfirmDialog({ title, body, confirmText = "Confirm", onConfirm }) {
    const dialog = document.getElementById("confirm-dialog");
    document.getElementById("confirm-dialog-title").textContent = title;
    document.getElementById("confirm-dialog-body").textContent = body;
    document.getElementById("confirm-dialog-ok").textContent = confirmText;
    pendingConfirmAction = onConfirm;
    dialog.showModal();
  }

  function initDialogs() {
    if (!("closedBy" in HTMLDialogElement.prototype)) {
      const isOutside = (e, dialog) => {
        const r = dialog.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
        let downOutside = false;
        dialog.addEventListener("pointerdown", (e) => { downOutside = isOutside(e, dialog); });
        dialog.addEventListener("pointerup", (e) => {
          if (downOutside && isOutside(e, dialog)) dialog.close();
        });
      }
    }
    const confirmDialog = document.getElementById("confirm-dialog");
    confirmDialog.addEventListener("close", async () => {
      const choice = confirmDialog.returnValue;
      const action = pendingConfirmAction;
      pendingConfirmAction = null;
      confirmDialog.returnValue = "";
      if (choice === "confirm" && typeof action === "function") {
        await action();
      }
    });
    document.querySelectorAll("dialog").forEach((dialog) => {
      if (dialog.id === "confirm-dialog") return;
      dialog.addEventListener("close", () => {
        dialog.returnValue = "";
      });
    });
  }

  // ---------- Sound & Haptic Feedback (Mobile Audio Unlock) ----------
  let sharedAudioCtx = null;

  function unlockAudio() {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return null;
      if (!sharedAudioCtx) sharedAudioCtx = new AudioCtx();
      if (sharedAudioCtx.state === "suspended") {
        sharedAudioCtx.resume().catch(() => {});
      }
      return sharedAudioCtx;
    } catch {
      return null;
    }
  }

  function playTone(type) {
    try {
      if (navigator.vibrate) {
        navigator.vibrate(type === "valid" ? 80 : type === "dup" ? [70, 50, 70] : [140, 60, 140]);
      }
      const ctx = unlockAudio();
      if (!ctx) return;
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.connect(gain);
      gain.connect(ctx.destination);
      gain.gain.setValueAtTime(0.08, now);
      if (type === "valid") {
        osc.frequency.setValueAtTime(660, now);
        osc.frequency.setValueAtTime(880, now + 0.08);
        osc.start(now);
        osc.stop(now + 0.18);
      } else if (type === "dup") {
        osc.frequency.setValueAtTime(440, now);
        osc.start(now);
        osc.stop(now + 0.22);
      } else {
        osc.type = "sawtooth";
        osc.frequency.setValueAtTime(220, now);
        osc.start(now);
        osc.stop(now + 0.28);
      }
    } catch {
      // Ignore audio restrictions
    }
  }

  // ---------- QR Payload, Rendering & Download ----------
  function buildQrPayload(attendee) {
    const payload = {
      v: 1,
      id: attendee.id,
      n: attendee.fullName
    };
    if (attendee.email) payload.e = attendee.email;
    if (attendee.phone) payload.p = attendee.phone;
    if (attendee.organization) payload.o = attendee.organization;
    if (attendee.departmentYear) payload.d = attendee.departmentYear;
    if (attendee.studentEnrollmentNumber) payload.sen = attendee.studentEnrollmentNumber;
    if (attendee.notes) payload.nt = attendee.notes;
    return JSON.stringify(payload);
  }

  function renderQRInto(container, text) {
    container.innerHTML = "";
    if (typeof window.qrcode === "function") {
      const qr = window.qrcode(0, "M");
      qr.addData(text);
      qr.make();
      container.innerHTML = qr.createSvgTag({ cellSize: 5, margin: 2, scalable: true });
    } else {
      const fallback = document.createElement("div");
      fallback.style.cssText = "padding: 16px; color: #111; font-weight: 700; text-align: center;";
      fallback.textContent = `QR Library Offline — Ticket: ${text}`;
      container.appendChild(fallback);
    }
  }

  function downloadPassPNG(attendee) {
    if (typeof window.qrcode !== "function") {
      alert("QR image generator is still loading. Use Print Pass or screenshot instead.");
      return;
    }
    const qr = window.qrcode(0, "M");
    qr.addData(buildQrPayload(attendee));
    qr.make();

    const canvas = document.createElement("canvas");
    const w = 640;
    const h = 820;
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");

    // Dark card background
    ctx.fillStyle = "#0b0b0d";
    ctx.fillRect(0, 0, w, h);

    // TEDx red top bar
    ctx.fillStyle = "#e62b1e";
    ctx.fillRect(0, 0, w, 18);

    // Event title
    ctx.fillStyle = "#e62b1e";
    ctx.font = "900 34px system-ui, sans-serif";
    ctx.fillText("TEDx", 44, 78);

    ctx.fillStyle = "#f5f5f7";
    ctx.font = "700 28px system-ui, sans-serif";
    ctx.fillText(cfg.EVENT_NAME || "TEDx Club", 142, 78);

    ctx.fillStyle = "#a1a1aa";
    ctx.font = "400 20px system-ui, sans-serif";
    ctx.fillText(`${cfg.EVENT_DATE || ""}  •  ${cfg.EVENT_VENUE || ""}`, 44, 114);

    // White QR container
    const qrBoxSize = 360;
    const qrX = (w - qrBoxSize) / 2;
    const qrY = 155;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(qrX, qrY, qrBoxSize, qrBoxSize);

    const count = qr.getModuleCount();
    const margin = 20;
    const cell = (qrBoxSize - margin * 2) / count;
    ctx.fillStyle = "#111111";
    for (let r = 0; r < count; r += 1) {
      for (let c = 0; c < count; c += 1) {
        if (qr.isDark(r, c)) {
          ctx.fillRect(qrX + margin + c * cell, qrY + margin + r * cell, Math.ceil(cell), Math.ceil(cell));
        }
      }
    }

    // Ticket ID & Attendee info
    ctx.textAlign = "center";
    ctx.fillStyle = "#f5f5f7";
    ctx.font = "800 30px ui-monospace, monospace";
    ctx.fillText(attendee.id, w / 2, 565);

    ctx.font = "700 32px system-ui, sans-serif";
    ctx.fillText(attendee.fullName, w / 2, 625);

    ctx.fillStyle = "#a1a1aa";
    ctx.font = "500 22px system-ui, sans-serif";
    ctx.fillText(attendee.organization || attendee.email, w / 2, 665);
    if (attendee.departmentYear) {
      ctx.fillText(attendee.departmentYear, w / 2, 700);
    }
    if (attendee.studentEnrollmentNumber) {
      ctx.fillText(`SEN: ${attendee.studentEnrollmentNumber}`, w / 2, 735);
    }

    ctx.fillStyle = "#71717a";
    ctx.font = "400 18px system-ui, sans-serif";
    ctx.fillText("Present this QR pass at the TEDx check-in desk", w / 2, 768);

    const link = document.createElement("a");
    link.download = `${attendee.id}-${attendee.fullName.replace(/[^a-z0-9]+/gi, "-")}.png`;
    link.href = canvas.toDataURL("image/png");
    link.click();
  }

  // ---------- App State & DOM References ----------
  let activePassAttendee = null;
  let html5Qr = null;
  let cameraRunning = false;
  let lastScannedCode = "";
  let lastScannedTime = 0;

  const DEFAULT_VOLUNTEER = { volunteerId: "Volunteer", station: "Main Gate" };

  function showNotice(el, message, tone = "") {
    el.textContent = message;
    el.hidden = false;
    el.style.borderColor =
      tone === "valid" ? "var(--valid-border)" :
      tone === "dup" ? "var(--dup-border)" :
      tone === "err" ? "var(--err-border)" :
      "var(--border-strong)";
  }

  function formatTime(iso) {
    if (!iso) return "-";
    try {
      return new Date(iso).toLocaleString([], {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit"
      });
    } catch {
      return iso;
    }
  }

  // ---------- Status Bar & Automatic Sync ----------
  async function updateStatusBar() {
    const netPill = document.getElementById("net-pill");
    const netText = document.getElementById("net-status-text");
    const syncPill = document.getElementById("sync-pill");
    const syncText = document.getElementById("sync-pill-text");

    const online = navigator.onLine;
    netPill.classList.toggle("is-offline", !online);
    netText.textContent = online ? "Online" : "Offline Mode";

    const snap = await DB.getDashboardSnapshot();
    syncPill.classList.toggle("is-pending", snap.pendingSync > 0);
    if (!DB.isSupabaseConfigured()) {
      syncText.textContent = `Local Mode • ${snap.totalCheckedIn} Checked In`;
    } else if (snap.pendingSync > 0) {
      syncText.textContent = `Pending Sync: ${snap.pendingSync}`;
    } else {
      syncText.textContent = `Synced • ${snap.totalCheckedIn} Checked In`;
    }
  }

  async function runAutoSync({ pullOnlyIfEmpty = false } = {}) {
    if (!DB.isSupabaseConfigured() || !navigator.onLine) {
      await updateStatusBar();
      return null;
    }
    const snap = await DB.getDashboardSnapshot();
    const res = snap.pendingSync > 0 || !pullOnlyIfEmpty
      ? await DB.syncPending()
      : await DB.pullFromSupabase();
    await refreshAllViews();
    return res;
  }

  // ---------- View Navigation ----------
  function switchView(viewName) {
    const validViews = new Set(["register", "scanner", "admin"]);
    const target = validViews.has(viewName) ? viewName : "register";

    document.querySelectorAll(".tab-btn").forEach((btn) => {
      const selected = btn.dataset.view === target;
      btn.setAttribute("aria-selected", selected ? "true" : "false");
    });

    document.querySelectorAll(".view-panel").forEach((panel) => {
      panel.hidden = panel.id !== `view-${target}`;
    });

    if (window.location.hash !== `#${target}`) {
      history.replaceState(null, "", `#${target}`);
    }

    if (target !== "scanner" && cameraRunning) {
      stopCamera();
    }
    if (target === "scanner") {
      renderVolunteerView();
    } else if (target === "admin") {
      renderAdminView();
    }
  }

  // ---------- View 1: Attendee Registration & Pass ----------
  function displayAttendeePass(attendee) {
    activePassAttendee = attendee;
    document.getElementById("ticket-empty").hidden = true;
    document.getElementById("ticket-pass").hidden = false;

    document.getElementById("pass-event-badge").textContent = `${cfg.EVENT_NAME || "TEDx Club"} Pass`;
    document.getElementById("pass-name").textContent = attendee.fullName;
    document.getElementById("pass-date").textContent = cfg.EVENT_DATE || "";
    document.getElementById("pass-venue").textContent = cfg.EVENT_VENUE || "";
    document.getElementById("pass-id").textContent = attendee.id;
    document.getElementById("pass-email").textContent = attendee.email;
    document.getElementById("pass-phone").textContent = attendee.phone || "-";
    document.getElementById("pass-org").textContent = attendee.organization || "-";
    document.getElementById("pass-dept").textContent = attendee.departmentYear || "-";
    document.getElementById("pass-sen").textContent = attendee.studentEnrollmentNumber || "-";

    renderQRInto(document.getElementById("pass-qr-box"), buildQrPayload(attendee));
  }

  function initRegisterView() {
    const form = document.getElementById("register-form");
    const emailInput = document.getElementById("reg-email");
    const submitBtn = document.getElementById("reg-submit-btn");
    const statusBox = document.getElementById("reg-status");

    emailInput.addEventListener("input", () => {
      emailInput.setCustomValidity("");
    });

    form.addEventListener("submit", async (e) => {
      e.preventDefault();

      // Enforce stricter email pattern with TLD
      const emailVal = emailInput.value.trim();
      if (emailVal && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(emailVal)) {
        emailInput.setCustomValidity("Enter a valid email address with a domain (e.g. name@college.edu).");
      } else {
        emailInput.setCustomValidity("");
      }

      if (!form.checkValidity()) {
        form.querySelectorAll("input, select, textarea").forEach((el) => {
          el.dispatchEvent(new Event("invalid", { cancelable: true }));
        });
        const firstInvalid = form.querySelector(":invalid");
        if (firstInvalid) firstInvalid.focus();
        return;
      }

      submitBtn.disabled = true;
      submitBtn.textContent = "Generating Pass...";

      try {
        const fd = new FormData(form);
        const result = await DB.registerAttendee({
          fullName: fd.get("fullName"),
          email: fd.get("email"),
          phone: fd.get("phone"),
          organization: fd.get("organization"),
          departmentYear: fd.get("departmentYear"),
          studentEnrollmentNumber: fd.get("studentEnrollmentNumber"),
          notes: fd.get("notes")
        });

        if (result.status === "EXISTS") {
          displayAttendeePass(result.attendee);
          showNotice(statusBox, `This student is already registered. Showing the existing pass for ${result.attendee.email} (${result.attendee.id}).`, "dup");
        } else if (result.status === "IDENTIFIER_CONFLICT") {
          showNotice(statusBox, result.message || "The email and enrollment number match different student records. Ask an organizer to resolve this.", "err");
        } else {
          displayAttendeePass(result.attendee);
          const syncNote = result.attendee.synced
            ? "Saved and ready for QR check-in."
            : "Saved locally with a unique operation ID and queued to sync.";
          showNotice(statusBox, `Registration complete! Ticket ID: ${result.attendee.id}. ${syncNote}`, "valid");
          form.reset();
        }
        await refreshAllViews();
      } catch (err) {
        showNotice(statusBox, `Could not save registration: ${err.message}`, "err");
      } finally {
        submitBtn.disabled = false;
        submitBtn.textContent = "Generate My QR Pass";
      }
    });

    const lookupForm = document.getElementById("lookup-form");
    const lookupStatus = document.getElementById("lookup-status");
    lookupForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!lookupForm.checkValidity()) {
        const firstInvalid = lookupForm.querySelector(":invalid");
        if (firstInvalid) firstInvalid.focus();
        return;
      }
      const q = document.getElementById("lookup-query").value.trim();
      const found = await DB.findAttendeeByEmailOrId(q);
      if (found) {
        displayAttendeePass(found);
        showNotice(lookupStatus, `Pass loaded for ${found.fullName} (${found.id}).`, "valid");
      } else {
        showNotice(lookupStatus, `No registered attendee found matching "${q}".`, "err");
      }
    });

    document.getElementById("download-pass-btn").addEventListener("click", () => {
      if (activePassAttendee) downloadPassPNG(activePassAttendee);
    });
    document.getElementById("print-pass-btn").addEventListener("click", () => {
      window.print();
    });
  }

  // ---------- View 2: Volunteer QR Scanner ----------
  function showScanResult(status, title, detail, attendee = null) {
    const box = document.getElementById("scan-result-box");
    const titleEl = document.getElementById("scan-result-title");
    const detailEl = document.getElementById("scan-result-detail");
    const detailsEl = document.getElementById("scan-attendee-details");
    box.className = "scan-result";
    if (status === "VALID") box.classList.add("is-valid");
    else if (status === "DUPLICATE") box.classList.add("is-dup");
    else if (status === "NOT_FOUND") box.classList.add("is-nf");
    titleEl.textContent = title;
    detailEl.textContent = detail;

    if (attendee) {
      detailsEl.hidden = false;
      document.getElementById("scan-det-id").textContent = attendee.id;
      document.getElementById("scan-det-phone").textContent = attendee.phone || "-";
      document.getElementById("scan-det-email").textContent = attendee.email || "-";
      document.getElementById("scan-det-sen").textContent = attendee.studentEnrollmentNumber || "-";
      document.getElementById("scan-det-org").textContent =
        [attendee.organization, attendee.departmentYear].filter(Boolean).join(" • ") || "-";
      const notesWrap = document.getElementById("scan-det-notes-wrap");
      if (attendee.notes) {
        notesWrap.hidden = false;
        document.getElementById("scan-det-notes").textContent = attendee.notes;
      } else {
        notesWrap.hidden = true;
      }
    } else {
      detailsEl.hidden = true;
    }
  }

  async function processScannedTicket(rawText) {
    const session = DEFAULT_VOLUNTEER;

    const clean = String(rawText || "").trim();
    const now = Date.now();
    if (clean === lastScannedCode && now - lastScannedTime < 3000) {
      return; // Prevent rapid duplicate trigger on same frame
    }
    lastScannedCode = clean;
    lastScannedTime = now;

    const acceptCollegeQr = document.getElementById("accept-college-qr")?.checked ?? true;
    let outcome;
    try {
      outcome = await DB.verifyAndCheckIn(clean, session.volunteerId, session.station, { acceptCollegeQr });
    } catch (error) {
      playTone("nf");
      showScanResult(
        "NOT_FOUND",
        "CHECK-IN FAILED",
        error instanceof Error ? error.message : "The attendee could not be verified. Check the connection and try again."
      );
      return;
    }
    if (outcome.status === "NEEDS_COLLEGE_DETAILS") {
      playTone("dup");
      openCollegeQrDialog(outcome);
      return;
    }

    if (outcome.status === "VALID") {
      playTone("valid");
      const sourceNote = outcome.fromQrOnly && !outcome.checkin?.synced
        ? " Scanned data saved locally and queued to sync."
        : "";
      showScanResult(
        "VALID",
        `VALID — ${outcome.attendee.fullName}`,
        `Checked in by ${session.volunteerId} (${session.station}).${sourceNote}`,
        outcome.attendee
      );
    } else if (outcome.status === "DUPLICATE") {
      playTone("dup");
      showScanResult(
        "DUPLICATE",
        `ALREADY CHECKED IN — ${outcome.attendee.fullName}`,
        `Already scanned by ${outcome.existing.volunteerId} at ${formatTime(outcome.existing.scannedAt)}.`,
        outcome.attendee
      );
    } else if (outcome.status === "STALE") {
      playTone("dup");
      showScanResult(
        "DUPLICATE",
        `SYNC REQUIRED — ${outcome.attendee.fullName}`,
        "This device has an outdated check-in state. Refresh the attendee list and scan again.",
        outcome.attendee
      );
    } else if (outcome.status === "PENDING_DELETION") {
      playTone("dup");
      showScanResult(
        "DUPLICATE",
        `DELETION PENDING — ${outcome.attendee.fullName}`,
        "Wait for the check-in deletion to sync before checking this student in again.",
        outcome.attendee
      );
    } else if (outcome.status === "SYNC_ERROR" || outcome.status === "IDENTIFIER_CONFLICT") {
      playTone("nf");
      showScanResult(
        "NOT_FOUND",
        "CHECK-IN NOT ACCEPTED",
        outcome.message || "The server could not confirm this check-in. Refresh the attendee list and retry.",
        outcome.attendee || null
      );
    } else {
      playTone("nf");
      showScanResult(
        "NOT_FOUND",
        `NOT FOUND — ${outcome.attendeeId}`,
        "This QR code does not match any registered attendee in the offline list. Try refreshing the list if online.",
        null
      );
    }

    await refreshScannerStats();
    await updateStatusBar();
  }

  function requestDeleteCheckin(attendeeId, attendeeName, feedbackEl = null) {
    openConfirmDialog({
      title: "Delete Student Check-In?",
      body: `Remove the check-in record for ${attendeeName} (${attendeeId})? Their registration stays in the database, and they will show as Not Checked In.`,
      confirmText: "Delete Check-In",
      onConfirm: async () => {
        const res = await DB.deleteCheckin(attendeeId);
        if (feedbackEl) {
          const msg = !res.ok
            ? res.reason || "The check-in deletion was not applied."
            : res.queued
            ? `Deleted check-in for ${attendeeName} locally. Deletion will sync to Supabase when online.`
            : `Deleted check-in for ${attendeeName} (${attendeeId}).`;
          showNotice(feedbackEl, msg, res.ok ? "dup" : "err");
        }
        await refreshAllViews();
      }
    });
  }

  function requestDeleteAttendee(attendeeId, attendeeName, feedbackEl = null) {
    openConfirmDialog({
      title: "Delete Attendee from List?",
      body: `Permanently delete ${attendeeName} (${attendeeId}) and any check-in record from the database?`,
      confirmText: "Delete Attendee",
      onConfirm: async () => {
        const res = await DB.deleteAttendee(attendeeId);
        if (feedbackEl) {
          const msg = !res.ok
            ? res.reason || "The attendee deletion was not applied."
            : res.queued
            ? `Deleted ${attendeeName} (${attendeeId}) locally. Deletion will sync to Supabase when online.`
            : `Deleted ${attendeeName} (${attendeeId}) from the list.`;
          showNotice(feedbackEl, msg, res.ok ? "dup" : "err");
        }
        await refreshAllViews();
      }
    });
  }

  async function refreshScannerStats() {
    const snap = await DB.getDashboardSnapshot();
    document.getElementById("scan-stat-checked").textContent = snap.totalCheckedIn;
    document.getElementById("scan-stat-pending").textContent = snap.pendingCheckins;
    document.getElementById("scan-stat-cached").textContent = snap.totalRegistered;
    document.getElementById("scan-sync-meta").textContent = snap.lastSyncAt
      ? `Last synced: ${formatTime(snap.lastSyncAt)}`
      : DB.isSupabaseConfigured()
        ? "Last synced: Not yet synced on this device"
        : "Local Demo Mode (add Supabase keys in config.js for cloud sync)";

    const recentWrap = document.getElementById("recent-scans-list");
    const checkins = (await DB.getAll("checkins"))
      .sort((a, b) => new Date(b.scannedAt) - new Date(a.scannedAt))
      .slice(0, 8);

    if (checkins.length === 0) {
      recentWrap.textContent = "No scans yet on this device.";
      return;
    }

    recentWrap.innerHTML = "";
    for (const c of checkins) {
      const row = document.createElement("div");
      row.style.cssText = "display:flex;justify-content:space-between;align-items:center;gap:0.5rem;padding:0.45rem 0;border-bottom:1px solid var(--border);";
      const left = document.createElement("span");
      left.innerHTML = `<strong></strong> <span style="color:var(--text-muted)"></span>`;
      left.querySelector("strong").textContent = c.attendeeName || c.attendeeId;
      left.querySelector("span").textContent = `(${c.attendeeId}) • ${c.volunteerId}`;

      const right = document.createElement("div");
      right.className = "btn-row";

      const badge = document.createElement("span");
      badge.className = c.synced ? "badge badge-ok" : "badge badge-pending";
      badge.textContent = c.synced ? "Synced" : "Pending";

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "btn btn-danger btn-sm";
      delBtn.textContent = "Delete";
      delBtn.addEventListener("click", () => {
        requestDeleteCheckin(c.attendeeId, c.attendeeName || c.attendeeId, document.getElementById("scan-sync-feedback"));
      });

      right.append(badge, delBtn);
      row.append(left, right);
      recentWrap.appendChild(row);
    }
  }

  async function populateCameraOptions(camSelect, camSelectWrap) {
    try {
      const devices = await window.Html5Qrcode.getCameras();
      if (devices && devices.length > 0) {
        const previousVal = camSelect.value;
        camSelect.innerHTML = "";
        devices.forEach((d, idx) => {
          const opt = document.createElement("option");
          opt.value = d.id;
          opt.textContent = d.label || `Camera ${idx + 1}`;
          camSelect.appendChild(opt);
        });
        if (previousVal && devices.some((d) => d.id === previousVal)) {
          camSelect.value = previousVal;
        } else {
          const backCam = devices.find((d) => /back|rear|environment/i.test(d.label));
          if (backCam) camSelect.value = backCam.id;
        }
        camSelectWrap.hidden = devices.length <= 1;
      }
    } catch {
      // Ignore if enumeration isn't supported
    }
  }

  async function startCamera() {
    if (cameraRunning) return;
    unlockAudio();
    if (typeof window.Html5Qrcode !== "function") {
      showScanResult("NOT_FOUND", "Scanner Library Unavailable", "html5-qrcode failed to load. Connect to internet once to cache it, or use Manual Ticket ID Entry below.");
      return;
    }

    if (!window.isSecureContext) {
      showScanResult("NOT_FOUND", "HTTPS Required for Live Camera", "Mobile browsers block live camera access on plain HTTP URLs. Use HTTPS (or localhost), or tap Scan from Photo / Manual Ticket ID below.");
      return;
    }

    const startBtn = document.getElementById("start-cam-btn");
    const stopBtn = document.getElementById("stop-cam-btn");
    const camSelectWrap = document.getElementById("camera-select-wrap");
    const camSelect = document.getElementById("camera-select");

    try {
      if (!html5Qr) html5Qr = new window.Html5Qrcode("qr-reader");

      // Start with environment rear camera directly to avoid double permission prompts on iOS/Android
      const cameraConfig = camSelect.value ? camSelect.value : { facingMode: "environment" };

      await html5Qr.start(
        cameraConfig,
        {
          fps: 10,
          qrbox: (viewfinderWidth, viewfinderHeight) => {
            const minEdge = Math.min(viewfinderWidth, viewfinderHeight);
            const size = Math.max(150, Math.min(260, Math.floor(minEdge * 0.72)));
            return { width: size, height: size };
          }
        },
        (decodedText) => {
          processScannedTicket(decodedText);
        }
      );
      cameraRunning = true;
      startBtn.disabled = true;
      stopBtn.disabled = false;

      if (!camSelect.value) {
        populateCameraOptions(camSelect, camSelectWrap);
      }
    } catch (err) {
      showScanResult("NOT_FOUND", "Camera Error", `${String(err)} — You can still use Scan from Photo or Manual Ticket ID below.`);
    }
  }

  async function scanFromPhotoFile(file) {
    if (!file) return;
    unlockAudio();
    if (typeof window.Html5Qrcode !== "function") {
      showScanResult("NOT_FOUND", "Scanner Library Unavailable", "html5-qrcode failed to load.");
      return;
    }
    try {
      if (cameraRunning) await stopCamera();
      if (!html5Qr) html5Qr = new window.Html5Qrcode("qr-reader");
      const decodedText = await html5Qr.scanFile(file, false);
      lastScannedCode = "";
      await processScannedTicket(decodedText);
    } catch {
      showScanResult("NOT_FOUND", "No QR Found in Photo", "Could not detect a clear QR code in that image. Try holding the camera steady closer to the QR code.");
    }
  }

  async function stopCamera() {
    if (!html5Qr || !cameraRunning) return;
    try {
      await html5Qr.stop();
    } catch {
      // Ignore stop race
    }
    cameraRunning = false;
    document.getElementById("start-cam-btn").disabled = false;
    document.getElementById("stop-cam-btn").disabled = true;
  }

  function renderVolunteerView() {
    const httpsWarn = document.getElementById("https-warning");
    if (httpsWarn) httpsWarn.hidden = window.isSecureContext;
    refreshScannerStats();
  }

  let pendingCollegeQrRaw = "";

  function openCollegeQrDialog(outcome) {
    const dialog = document.getElementById("college-qr-dialog");
    const parsed = outcome.collegeParsed || {};
    pendingCollegeQrRaw = outcome.rawText || outcome.attendeeId || "";

    document.getElementById("clg-id").value = parsed.id || outcome.attendeeId || "";
    document.getElementById("clg-name").value = parsed.fullName || "";
    document.getElementById("clg-email").value = parsed.email || "";
    document.getElementById("clg-phone").value = parsed.phone || "";
    document.getElementById("clg-org").value = parsed.organization || "";
    document.getElementById("clg-dept").value = parsed.departmentYear || "";
    document.getElementById("clg-sen").value = parsed.studentEnrollmentNumber || "";

    if (!dialog.open) {
      dialog.showModal();
    }
    document.getElementById("clg-name").focus();
  }

  function initScannerView() {
    const collegeDialog = document.getElementById("college-qr-dialog");
    const collegeForm = document.getElementById("college-qr-form");
    const collegeFeedback = document.getElementById("college-qr-feedback");

    document.getElementById("clg-cancel-btn").addEventListener("click", () => {
      collegeDialog.close("cancel");
    });

    collegeForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      collegeFeedback.hidden = true;
      if (!collegeForm.checkValidity()) {
        collegeForm.querySelectorAll("input").forEach((el) => {
          el.dispatchEvent(new Event("invalid", { cancelable: true }));
        });
        const firstInvalid = collegeForm.querySelector(":invalid");
        if (firstInvalid) firstInvalid.focus();
        return;
      }

      const session = DEFAULT_VOLUNTEER;
      const fd = new FormData(collegeForm);
      let outcome;
      try {
        outcome = await DB.saveCollegeQrAttendeeAndCheckIn(
          {
            id: fd.get("id"),
            fullName: fd.get("fullName"),
            email: fd.get("email"),
            phone: fd.get("phone"),
            organization: fd.get("organization"),
            departmentYear: fd.get("departmentYear"),
            studentEnrollmentNumber: fd.get("studentEnrollmentNumber"),
            notes: `College Email QR (${String(pendingCollegeQrRaw).slice(0, 60)})`,
            rawText: pendingCollegeQrRaw
          },
          session.volunteerId,
          session.station
        );
      } catch (error) {
        showNotice(collegeFeedback, `Could not save scanned student: ${error.message}`, "err");
        return;
      }

      if (outcome.status === "IDENTIFIER_CONFLICT" || outcome.status === "SYNC_ERROR") {
        showNotice(
          collegeFeedback,
          outcome.message || "The student details could not be reconciled with the registered records.",
          "err"
        );
        return;
      }

      collegeDialog.close("saved");
      if (outcome.status === "VALID") {
        playTone("valid");
        showScanResult(
          "VALID",
          `SAVED & CHECKED IN — ${outcome.attendee.fullName}`,
          `College QR saved to database and checked in.`,
          outcome.attendee
        );
      } else if (outcome.status === "DUPLICATE") {
        playTone("dup");
        showScanResult(
          "DUPLICATE",
          `ALREADY CHECKED IN — ${outcome.attendee.fullName}`,
          `Already scanned at ${formatTime(outcome.existing.scannedAt)}.`,
          outcome.attendee
        );
      } else if (outcome.status === "STALE" || outcome.status === "PENDING_DELETION") {
        showScanResult(
          "DUPLICATE",
          "CHECK-IN NOT ACCEPTED",
          outcome.status === "STALE"
            ? "This device has an outdated check-in state. Refresh and retry."
            : "Wait for the pending deletion to sync before checking this student in again.",
          outcome.attendee
        );
      }
      await refreshAllViews();
    });

    document.getElementById("start-cam-btn").addEventListener("click", startCamera);
    document.getElementById("stop-cam-btn").addEventListener("click", stopCamera);
    const fileInput = document.getElementById("qr-file-input");
    document.getElementById("scan-photo-btn").addEventListener("click", () => {
      fileInput.click();
    });
    fileInput.addEventListener("change", async () => {
      const file = fileInput.files?.[0];
      fileInput.value = "";
      if (file) await scanFromPhotoFile(file);
    });
    document.getElementById("camera-select").addEventListener("change", async () => {
      if (cameraRunning) {
        await stopCamera();
        await startCamera();
      }
    });

    const manualForm = document.getElementById("manual-checkin-form");
    manualForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!manualForm.checkValidity()) {
        const firstInvalid = manualForm.querySelector(":invalid");
        if (firstInvalid) firstInvalid.focus();
        return;
      }
      const input = document.getElementById("manual-ticket-id");
      const val = input.value.trim();
      lastScannedCode = ""; // Allow manual re-check immediately
      await processScannedTicket(val);
      input.value = "";
      syncAria(input, false);
    });

    const syncFeedback = document.getElementById("scan-sync-feedback");
    document.getElementById("sync-now-btn").addEventListener("click", async () => {
      if (!DB.isSupabaseConfigured()) {
        showNotice(syncFeedback, "Supabase is not configured yet. Add your URL & anon key in config.js.", "dup");
        return;
      }
      if (!navigator.onLine) {
        showNotice(syncFeedback, "You are offline. Check-ins are saved safely on this phone and will sync automatically when online.", "dup");
        return;
      }
      const res = await DB.syncPending();
      if (res && res.ok) {
        const syncNotes = [];
        if (res.conflicts) syncNotes.push(`${res.conflicts} already checked in`);
        if (res.registrationDuplicates) syncNotes.push(`${res.registrationDuplicates} duplicate registrations reconciled`);
        if (res.registrationConflicts) syncNotes.push(`${res.registrationConflicts} registration conflicts need review`);
        if (res.staleCheckins) syncNotes.push(`${res.staleCheckins} stale scans discarded`);
        showNotice(
          syncFeedback,
          `Sync complete: ${res.uploadedCheckins || 0} check-ins uploaded${syncNotes.length ? ` (${syncNotes.join("; ")})` : ""}.`,
          res.registrationConflicts ? "err" : "valid"
        );
      } else {
        showNotice(syncFeedback, `Sync error: ${res?.reason || "Unknown error"}`, "err");
      }
      await refreshAllViews();
    });

    document.getElementById("pull-list-btn").addEventListener("click", async () => {
      if (!DB.isSupabaseConfigured()) {
        showNotice(syncFeedback, "Local Demo Mode active. Add Supabase keys in config.js to pull remote attendees.", "dup");
        return;
      }
      if (!navigator.onLine) {
        showNotice(syncFeedback, "Cannot refresh while offline. Using locally cached attendee list.", "err");
        return;
      }
      const res = await DB.pullFromSupabase();
      if (res.ok) {
        showNotice(syncFeedback, `Cached ${res.attendeesCount} attendees and ${res.checkinsCount} check-ins for offline scanning.`, "valid");
      } else {
        showNotice(syncFeedback, `Refresh failed: ${res.reason}`, "err");
      }
      await refreshAllViews();
    });
  }

  // ---------- View 3: Admin Dashboard ----------
  async function renderAdminView() {
    const snap = await DB.getDashboardSnapshot();
    const rate = snap.totalRegistered > 0
      ? Math.round((snap.totalCheckedIn / snap.totalRegistered) * 100)
      : 0;

    document.getElementById("adm-total-reg").textContent = snap.totalRegistered;
    document.getElementById("adm-total-in").textContent = snap.totalCheckedIn;
    document.getElementById("adm-rate").textContent = `${rate}%`;
    document.getElementById("adm-pending").textContent = snap.pendingSync;
    document.getElementById("admin-sync-label").textContent = snap.lastSyncAt
      ? `Last synced with Supabase: ${formatTime(snap.lastSyncAt)}`
      : DB.isSupabaseConfigured()
        ? "Supabase connected — click Sync with Supabase to pull latest records."
        : "Local Demo Mode — data stored in browser IndexedDB.";

    const volStatsWrap = document.getElementById("admin-volunteer-stats");
    const volEntries = Object.entries(snap.volunteerStats);
    volStatsWrap.innerHTML = "";
    if (volEntries.length === 0) {
      const chip = document.createElement("span");
      chip.className = "chip";
      chip.textContent = "No check-ins recorded yet.";
      volStatsWrap.appendChild(chip);
    } else {
      for (const [vol, count] of volEntries.sort((a, b) => b[1] - a[1])) {
        const chip = document.createElement("span");
        chip.className = "chip";
        chip.textContent = `${vol}: ${count} check-in${count === 1 ? "" : "s"}`;
        volStatsWrap.appendChild(chip);
      }
    }

    const query = document.getElementById("admin-search").value.trim().toLowerCase();
    const filter = document.getElementById("admin-status-filter").value;

    const filtered = snap.merged.filter((item) => {
      if (filter === "checked_in" && !item.checkedIn) return false;
      if (filter === "not_checked_in" && item.checkedIn) return false;
      if (filter === "pending_sync" && item.synced && (!item.checkin || item.checkin.synced)) return false;

      if (!query) return true;
      const haystack = `${item.id} ${item.fullName} ${item.email} ${item.phone} ${item.organization} ${item.departmentYear} ${item.studentEnrollmentNumber}`.toLowerCase();
      return haystack.includes(query);
    });

    const tbody = document.getElementById("admin-table-body");
    tbody.innerHTML = "";
    if (filtered.length === 0) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 7;
      td.style.cssText = "text-align:center;color:var(--text-muted);padding:1.5rem;";
      td.textContent = "No matching attendees found.";
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }

    for (const row of filtered) {
      const tr = document.createElement("tr");

      const tdId = document.createElement("td");
      tdId.dataset.label = "Ticket ID";
      tdId.style.fontFamily = "ui-monospace, monospace";
      tdId.style.fontWeight = "700";
      tdId.textContent = row.id;

      const tdPerson = document.createElement("td");
      tdPerson.dataset.label = "Attendee";
      const nameDiv = document.createElement("div");
      nameDiv.style.fontWeight = "600";
      nameDiv.textContent = row.fullName;
      const contactDiv = document.createElement("div");
      contactDiv.style.cssText = "font-size:0.82rem;color:var(--text-muted);";
      contactDiv.textContent = `${row.email}${row.phone ? ` • ${row.phone}` : ""}`;
      tdPerson.append(nameDiv, contactDiv);

      const tdOrg = document.createElement("td");
      tdOrg.dataset.label = "Organization";
      tdOrg.textContent = [row.organization, row.departmentYear].filter(Boolean).join(" • ") || "-";

      const tdStatus = document.createElement("td");
      tdStatus.dataset.label = "Status";
      const badge = document.createElement("span");
      if (row.checkedIn) {
        if (row.checkin && !row.checkin.synced) {
          badge.className = "badge badge-pending";
          badge.textContent = "Checked In (Pending Sync)";
        } else {
          badge.className = "badge badge-ok";
          badge.textContent = "Checked In";
        }
      } else {
        badge.className = "badge badge-wait";
        badge.textContent = "Not Checked In";
      }
      tdStatus.appendChild(badge);

      const tdVol = document.createElement("td");
      tdVol.dataset.label = "Volunteer";
      tdVol.textContent = row.checkin ? `${row.checkin.volunteerId} (${row.checkin.station || "Gate"})` : "-";

      const tdTime = document.createElement("td");
      tdTime.dataset.label = "Scanned At";
      tdTime.textContent = row.checkin ? formatTime(row.checkin.scannedAt) : "-";

      const tdAct = document.createElement("td");
      tdAct.dataset.label = "Actions";
      const actWrap = document.createElement("div");
      actWrap.className = "btn-row";

      const qrBtn = document.createElement("button");
      qrBtn.type = "button";
      qrBtn.className = "btn btn-sm";
      qrBtn.textContent = "QR";
      qrBtn.addEventListener("click", () => {
        document.getElementById("pass-dialog-title").textContent = row.fullName;
        document.getElementById("pass-dialog-sub").textContent = `${row.organization || row.email} • ${row.departmentYear || "Attendee"}`;
        document.getElementById("dialog-qr-id").textContent = row.id;
        renderQRInto(document.getElementById("dialog-qr-box"), buildQrPayload(row));
        document.getElementById("pass-dialog").showModal();
      });
      actWrap.appendChild(qrBtn);

      if (!row.checkedIn) {
        const chkBtn = document.createElement("button");
        chkBtn.type = "button";
        chkBtn.className = "btn btn-primary btn-sm";
        chkBtn.textContent = "Check In";
        chkBtn.addEventListener("click", async () => {
          await DB.verifyAndCheckIn(row.id, "Admin", "Admin Desk");
          await refreshAllViews();
        });
        actWrap.appendChild(chkBtn);
      } else {
        const undoChkBtn = document.createElement("button");
        undoChkBtn.type = "button";
        undoChkBtn.className = "btn btn-sm";
        undoChkBtn.textContent = "Undo Check-In";
        undoChkBtn.addEventListener("click", () => {
          requestDeleteCheckin(row.id, row.fullName, document.getElementById("admin-feedback"));
        });
        actWrap.appendChild(undoChkBtn);
      }

      const delAttBtn = document.createElement("button");
      delAttBtn.type = "button";
      delAttBtn.className = "btn btn-danger btn-sm";
      delAttBtn.textContent = "Delete";
      delAttBtn.addEventListener("click", () => {
        requestDeleteAttendee(row.id, row.fullName, document.getElementById("admin-feedback"));
      });
      actWrap.appendChild(delAttBtn);

      tdAct.appendChild(actWrap);
      tr.append(tdId, tdPerson, tdOrg, tdStatus, tdVol, tdTime, tdAct);
      tbody.appendChild(tr);
    }
  }

  function exportCSV(merged) {
    const headers = [
      "Ticket ID",
      "Full Name",
      "Email",
      "Phone",
      "Organization",
      "Department / Year",
      "Student Enrollment Number (SEN)",
      "Notes",
      "Registered At",
      "Checked In",
      "Volunteer",
      "Station",
      "Scanned At",
      "Synced"
    ];
    const escapeCell = (val) => `"${String(val ?? "").replace(/"/g, '""')}"`;
    const rows = merged.map((r) => [
      r.id,
      r.fullName,
      r.email,
      r.phone,
      r.organization,
      r.departmentYear,
      r.studentEnrollmentNumber,
      r.notes,
      r.createdAt,
      r.checkedIn ? "Yes" : "No",
      r.checkin?.volunteerId || "",
      r.checkin?.station || "",
      r.checkin?.scannedAt || "",
      r.checkin ? (r.checkin.synced ? "Yes" : "Pending") : ""
    ]);
    const csv = [headers, ...rows].map((row) => row.map(escapeCell).join(",")).join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `tedx-attendance-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  function initAdminView() {
    const feedback = document.getElementById("admin-feedback");

    document.getElementById("admin-search").addEventListener("input", renderAdminView);
    document.getElementById("admin-status-filter").addEventListener("change", renderAdminView);
    document.getElementById("admin-filter-form").addEventListener("submit", (e) => e.preventDefault());

    document.getElementById("admin-sync-btn").addEventListener("click", async () => {
      if (!DB.isSupabaseConfigured()) {
        showNotice(feedback, "Supabase is not configured in config.js yet.", "dup");
        return;
      }
      if (!navigator.onLine) {
        showNotice(feedback, "Device is offline. Connect to internet to sync with Supabase.", "err");
        return;
      }
      const res = await DB.syncPending();
      if (res?.ok) {
        const syncNotes = [];
        if (res.conflicts) syncNotes.push(`${res.conflicts} already checked in`);
        if (res.registrationDuplicates) syncNotes.push(`${res.registrationDuplicates} duplicate registrations reconciled`);
        if (res.registrationConflicts) syncNotes.push(`${res.registrationConflicts} registration conflicts need review`);
        if (res.staleCheckins) syncNotes.push(`${res.staleCheckins} stale scans discarded`);
        showNotice(
          feedback,
          `Synced with Supabase (${res.uploadedCheckins || 0} check-ins uploaded${syncNotes.length ? `; ${syncNotes.join("; ")}` : ""}).`,
          res.registrationConflicts ? "err" : "valid"
        );
      } else {
        showNotice(feedback, `Sync failed: ${res?.reason || "Unknown error"}`, "err");
      }
      await refreshAllViews();
    });

    document.getElementById("admin-export-btn").addEventListener("click", async () => {
      const snap = await DB.getDashboardSnapshot();
      exportCSV(snap.merged);
      showNotice(feedback, `Exported ${snap.merged.length} attendee records to CSV.`, "valid");
    });

    document.getElementById("admin-seed-btn").addEventListener("click", async () => {
      const count = await DB.seedSampleAttendees();
      showNotice(feedback, `Loaded ${count} sample attendees (TEDX01–TEDX05) for testing.`, "valid");
      await refreshAllViews();
    });

    document.getElementById("admin-clear-btn").addEventListener("click", () => {
      openConfirmDialog({
        title: "Clear Local Cache?",
        body: "This clears the locally cached attendees and check-ins after all queued registrations, check-ins, and deletions have synced.",
        confirmText: "Delete Local Data",
        onConfirm: async () => {
          const result = await DB.clearAllLocalData();
          showNotice(
            feedback,
            result.ok ? "Local browser cache cleared." : result.reason,
            result.ok ? "dup" : "err"
          );
          await refreshAllViews();
        }
      });
    });
  }

  async function refreshAllViews() {
    await updateStatusBar();
    await refreshScannerStats();
    await renderAdminView();
  }

  // ---------- Boot ----------
  document.addEventListener("DOMContentLoaded", async () => {
    document.getElementById("brand-event-name").textContent = cfg.EVENT_NAME || "TEDx Club";
    document.getElementById("brand-event-meta").textContent =
      [cfg.EVENT_DATE, cfg.EVENT_VENUE].filter(Boolean).join(" • ") || cfg.EVENT_TAGLINE || "";

    const setupBanner = document.getElementById("setup-banner");
    setupBanner.hidden = DB.isSupabaseConfigured();
    document.getElementById("banner-seed-btn").addEventListener("click", async () => {
      await DB.seedSampleAttendees();
      const first = await DB.getOne("attendees", "TEDX01");
      if (first) displayAttendeePass(first);
      await refreshAllViews();
    });

    initValidationHelpers();
    initDialogs();
    initRegisterView();
    initScannerView();
    initAdminView();

    document.querySelectorAll(".tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => switchView(btn.dataset.view));
    });

    if ("serviceWorker" in navigator) {
      if (navigator.serviceWorker.controller) {
        let reloadingForUpdate = false;
        navigator.serviceWorker.addEventListener("controllerchange", () => {
          if (reloadingForUpdate) return;
          reloadingForUpdate = true;
          window.location.reload();
        });
      }
      navigator.serviceWorker.register("sw.js")
        .then((registration) => registration.update())
        .catch(() => {});
    }

    window.addEventListener("online", () => {
      runAutoSync().catch(() => {});
    });
    window.addEventListener("offline", () => {
      updateStatusBar();
    });

    const initialHash = window.location.hash.replace(/^#/, "");
    switchView(initialHash || "register");

    await DB.openDB();
    await refreshAllViews();

    if (DB.isSupabaseConfigured() && navigator.onLine) {
      runAutoSync({ pullOnlyIfEmpty: false }).catch(() => {});
    }

    const intervalMs = Number(cfg.AUTO_SYNC_INTERVAL_MS) || 20000;
    setInterval(() => {
      if (DB.isSupabaseConfigured() && navigator.onLine) {
        runAutoSync({ pullOnlyIfEmpty: false }).catch(() => {});
      }
    }, intervalMs);
  });
})();
